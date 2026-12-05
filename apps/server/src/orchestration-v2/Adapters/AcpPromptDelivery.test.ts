// @effect-diagnostics nodeBuiltinImport:off
import * as NodeSqlite from "node:sqlite";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CheckpointId,
  MessageId,
  type ModelSelection,
  ProviderInstanceId,
  ProviderSessionId,
  RunId,
  ThreadId,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";

import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  makeAcpAdapterV2,
  type AcpAdapterV2ExtensionContext,
  type AcpAdapterV2Flavor,
  type AcpAdapterV2RuntimeInput,
} from "@t3tools/provider-acp/server/adapter";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";

import * as DocumentText from "../../provider/DocumentText.ts";
import { makeTurnInput } from "./AcpAdapterV2.testkit.ts";
import { makeAntigravityAcpAdapterFlavor } from "./AntigravityAdapterV2.ts";

const USER_INPUT = 14;
const PLANNER_RESPONSE = 15;
const ERROR_MESSAGE = 17;
const CHECKPOINT = 23;
const DONE = 3;
const CLEARED = 5;

const layerHost = TestProviderHost.layer().pipe(
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const layerSession = Layer.mergeAll(
  DocumentText.layer.pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  NodeServices.layer,
  NodeCrypto.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  layerHost,
);

const DEFAULT_MODEL_SELECTION = {
  instanceId: ProviderInstanceId.make("antigravity-delivery-test"),
  model: "gemini-3-pro",
} satisfies ModelSelection;

const DEFAULT_RUNTIME_POLICY = {
  runtimeMode: "full-access" as const,
  interactionMode: "default" as const,
  cwd: process.cwd(),
} satisfies ProviderAdapter.ProviderAdapterV2RuntimePolicy;

const promptTextBlocks = (prompt: ReadonlyArray<EffectAcpSchema.ContentBlock>): string =>
  prompt
    .filter(
      (block): block is Extract<EffectAcpSchema.ContentBlock, { type: "text" }> =>
        block.type === "text",
    )
    .map((block) => block.text)
    .join("\n---\n");

interface FakeRuntimeController {
  readonly runtime: AcpSessionRuntime.AcpSessionRuntime["Service"];
  readonly sendUpdate: (notification: EffectAcpSchema.SessionNotification) => Effect.Effect<void>;
  readonly triggerTermination: () => Effect.Effect<void>;
  readonly prompts: Array<{
    readonly sessionId: string;
    readonly prompt: ReadonlyArray<EffectAcpSchema.ContentBlock>;
  }>;
  readonly steers: Array<{ readonly sessionId: string; readonly text: string }>;
}

interface FakeRuntimeHooks {
  readonly initialSessionId?: string;
  readonly onPrompt?: (input: {
    readonly sessionId: string;
    readonly prompt: ReadonlyArray<EffectAcpSchema.ContentBlock>;
    readonly promptIndex: number;
    readonly sendUpdate: (notification: EffectAcpSchema.SessionNotification) => Effect.Effect<void>;
    readonly dispatched?: Deferred.Deferred<void>;
  }) => Effect.Effect<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>;
  readonly onResumeOrLoad?: (input: {
    readonly sessionId: string;
    readonly sendUpdate: (notification: EffectAcpSchema.SessionNotification) => Effect.Effect<void>;
  }) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  readonly onFork?: (sourceSessionId: string) => Effect.Effect<string>;
}

function makeFakeAcpRuntime(
  runtimeInput: {
    readonly resumeSessionId?: string | undefined;
    readonly onTermination?: AcpAdapterV2RuntimeInput["onTermination"] | undefined;
  },
  hooks: FakeRuntimeHooks,
  shared: {
    readonly prompts: FakeRuntimeController["prompts"];
    readonly steers: FakeRuntimeController["steers"];
    nextSessionNumber: number;
  },
): Effect.Effect<FakeRuntimeController> {
  return Effect.sync(() => {
    let currentSessionId =
      runtimeInput.resumeSessionId ??
      hooks.initialSessionId ??
      `session-${shared.nextSessionNumber++}`;
    let sessionUpdateHandler:
      | Parameters<AcpSessionRuntime.AcpSessionRuntime["Service"]["handleSessionUpdate"]>[0]
      | undefined;

    const sendUpdate = (notification: EffectAcpSchema.SessionNotification): Effect.Effect<void> =>
      sessionUpdateHandler === undefined
        ? Effect.void
        : Effect.orDie(sessionUpdateHandler(notification));

    let currentModel = "gemini-3-pro";
    const modelConfigOptions = (): ReadonlyArray<EffectAcpSchema.SessionConfigOption> => [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: currentModel,
        options: [
          { value: "gemini-3-pro", name: "Gemini 3 Pro" },
          { value: "gemini-3-flash", name: "Gemini 3 Flash" },
        ],
      },
    ];

    const makeStartResult = (
      sessionId: string,
    ): AcpSessionRuntime.AcpSessionRuntimeStartResult => ({
      sessionId,
      initializeResult: {
        protocolVersion: 1,
        agentInfo: { name: "antigravity", version: "1.6.0" },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {}, fork: {} },
        },
      },
      modelConfigId: "model",
      sessionSetupResult: {
        sessionId,
        configOptions: [...modelConfigOptions()],
        models: {
          availableModels: [
            { modelId: "gemini-3-pro", name: "Gemini 3 Pro" },
            { modelId: "gemini-3-flash", name: "Gemini 3 Flash" },
          ],
          currentModelId: currentModel,
        },
      },
    });

    const noop = () => Effect.void;
    const unsupported = () =>
      Effect.fail(
        new EffectAcpErrors.AcpTransportError({ detail: "not used in test", cause: null }),
      );

    const runtime: AcpSessionRuntime.AcpSessionRuntime["Service"] = {
      handleRequestPermission: noop,
      handleElicitation: noop,
      handleMcpConnect: noop,
      handleMcpMessage: noop,
      handleMcpDisconnect: noop,
      handleMcpNotification: noop,
      handleReadTextFile: noop,
      handleWriteTextFile: noop,
      handleCreateTerminal: noop,
      handleTerminalOutput: noop,
      handleTerminalWaitForExit: noop,
      handleTerminalKill: noop,
      handleTerminalRelease: noop,
      handleSessionUpdate: (handler) =>
        Effect.sync(() => {
          sessionUpdateHandler = handler;
        }),
      handleElicitationComplete: noop,
      handleUnknownExtRequest: noop,
      handleUnknownExtNotification: noop,
      handleExtRequest: noop,
      handleExtNotification: noop,
      initialize: () => Effect.succeed(makeStartResult(currentSessionId).initializeResult),
      start: () => Effect.succeed(makeStartResult(currentSessionId)),
      getEvents: () => Stream.empty,
      drainEvents: Effect.void,
      getModeState: Effect.undefined,
      getConfigOptions: Effect.sync(() => modelConfigOptions()),
      configOptionChanges: Stream.empty,
      loadSession: (sessionId) =>
        Effect.gen(function* () {
          currentSessionId = sessionId;
          if (hooks.onResumeOrLoad !== undefined) {
            yield* hooks.onResumeOrLoad({ sessionId, sendUpdate });
          }
          return makeStartResult(sessionId);
        }),
      resumeSession: (sessionId) =>
        Effect.gen(function* () {
          currentSessionId = sessionId;
          if (hooks.onResumeOrLoad !== undefined) {
            yield* hooks.onResumeOrLoad({ sessionId, sendUpdate });
          }
          return makeStartResult(sessionId);
        }),
      forkSession: (sourceSessionId) =>
        Effect.gen(function* () {
          const forkedId =
            hooks.onFork === undefined
              ? `session-fork-${shared.nextSessionNumber++}`
              : yield* hooks.onFork(sourceSessionId);
          currentSessionId = forkedId;
          return makeStartResult(forkedId);
        }),
      listSessions: () => Effect.succeed({ sessions: [] }),
      closeSession: () => Effect.succeed({}),
      deleteSession: () => Effect.succeed({}),
      listProviders: unsupported(),
      setProvider: unsupported,
      disableProvider: unsupported,
      logout: unsupported(),
      prompt: (payload, promptOptions) =>
        Effect.gen(function* () {
          const promptIndex = shared.prompts.length;
          shared.prompts.push({ sessionId: currentSessionId, prompt: payload.prompt });
          if (hooks.onPrompt !== undefined) {
            return yield* hooks.onPrompt({
              sessionId: currentSessionId,
              prompt: payload.prompt,
              promptIndex,
              sendUpdate,
              ...(promptOptions?.dispatched === undefined
                ? {}
                : { dispatched: promptOptions.dispatched }),
            });
          }
          if (promptOptions?.dispatched !== undefined) {
            yield* Deferred.succeed(promptOptions.dispatched, undefined);
          }
          return { stopReason: "end_turn" as const };
        }),
      cancel: Effect.void,
      setMode: () => Effect.succeed({}),
      setSessionModel: (modelId) =>
        Effect.sync(() => {
          currentModel = modelId;
          return {};
        }),
      setConfigOption: (configId, value) =>
        Effect.sync(() => {
          if (configId === "model" && typeof value === "string") {
            currentModel = value;
          }
          return { configOptions: [...modelConfigOptions()] };
        }),
      setModel: (model) =>
        Effect.sync(() => {
          currentModel = model;
        }),
      request: () => Effect.succeed({}),
      notify: () => Effect.void,
    };

    return {
      runtime,
      sendUpdate,
      triggerTermination: () =>
        runtimeInput.onTermination?.(
          new EffectAcpErrors.AcpTransportError({ detail: "terminated", cause: null }),
        ) ?? Effect.void,
      prompts: shared.prompts,
      steers: shared.steers,
    };
  });
}

function makeStepsDbHelper(conversationsDir: string) {
  const nextIdxBySession = new Map<string, number>();
  const dbPathFor = (sessionId: string) => `${conversationsDir}/${sessionId}.db`;
  const withDb = <A>(sessionId: string, fn: (db: NodeSqlite.DatabaseSync) => A): A => {
    const db = new NodeSqlite.DatabaseSync(dbPathFor(sessionId));
    try {
      db.exec("PRAGMA journal_mode = WAL");
      db.exec(
        "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
      );
      return fn(db);
    } finally {
      db.close();
    }
  };
  const appendStep = (
    sessionId: string,
    stepType: number,
    status: number,
    payload: Buffer | string,
  ): number =>
    withDb(sessionId, (db) => {
      const idx = nextIdxBySession.get(sessionId) ?? 0;
      nextIdxBySession.set(sessionId, idx + 1);
      db.prepare(
        "INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)",
      ).run(idx, stepType, status, typeof payload === "string" ? Buffer.from(payload) : payload);
      return idx;
    });
  const recordCleanPromptTurn = (
    sessionId: string,
    prompt: ReadonlyArray<EffectAcpSchema.ContentBlock>,
    reply = "done",
  ) => {
    appendStep(sessionId, USER_INPUT, DONE, promptTextBlocks(prompt));
    appendStep(sessionId, PLANNER_RESPONSE, DONE, reply);
  };
  return { dbPathFor, withDb, appendStep, recordCleanPromptTurn, nextIdxBySession };
}

function makeHarness(options?: {
  readonly profileDirectory?: string;
  readonly optedIn?: boolean;
  readonly runtimeHooks?: FakeRuntimeHooks;
  readonly flavorPatch?: Partial<AcpAdapterV2Flavor>;
  readonly wrapFlavor?: (flavor: AcpAdapterV2Flavor) => AcpAdapterV2Flavor;
  readonly testHooks?: Parameters<typeof makeAcpAdapterV2>[0]["testHooks"];
}) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const profileDirectory =
      options?.profileDirectory ??
      (yield* fs.makeTempDirectoryScoped({ prefix: "t3-acp-delivery-" }));
    const conversationsDir = path.join(profileDirectory, "antigravity-acp", "conversations");
    yield* fs.makeDirectory(conversationsDir, { recursive: true });
    const db = makeStepsDbHelper(conversationsDir);

    const shared = {
      prompts: [] as FakeRuntimeController["prompts"],
      steers: [] as FakeRuntimeController["steers"],
      nextSessionNumber: 1,
    };
    const controllers: Array<FakeRuntimeController> = [];
    let extensionContext: AcpAdapterV2ExtensionContext | undefined;

    const fullFlavor = makeAntigravityAcpAdapterFlavor({
      instanceId: DEFAULT_MODEL_SELECTION.instanceId,
      selfInvocation: yield* resolveSelfInvocation(),
      profileDirectory,
      makeRuntime: (input) =>
        makeFakeAcpRuntime(input, options?.runtimeHooks ?? {}, shared).pipe(
          Effect.tap((controller) =>
            Effect.sync(() => {
              controllers.push(controller);
            }),
          ),
          Effect.map((controller) => controller.runtime),
        ),
      withProcess: (_stop, task) => task,
      defaultModel: Effect.succeed("gemini-3-pro"),
      digest: yield* Digest.Digest,
      random: yield* SecureRandom.SecureRandom,
      fileSystem: fs,
      path,
      host: yield* ProviderHost.ProviderHost,
    });

    const { readPromptHistoryEpoch: _omitted, ...nonOptedInFlavor } = fullFlavor;
    const baseFlavor: AcpAdapterV2Flavor = {
      ...(options?.optedIn === false ? nonOptedInFlavor : fullFlavor),
      // Disable background hold timers unless a test explicitly patches them.
      deferFinalizeForBackgroundWork: false,
      replyEndsWithUsageUpdate: false,
      registerExtensions: (ctx) =>
        Effect.sync(() => {
          extensionContext = ctx;
        }),
      ...options?.flavorPatch,
    };
    const flavor = options?.wrapFlavor === undefined ? baseFlavor : options.wrapFlavor(baseFlavor);

    const adapter = yield* makeAcpAdapterV2({
      instanceId: DEFAULT_MODEL_SELECTION.instanceId,
      flavor,
      selfInvocation: yield* resolveSelfInvocation(),
      continuationRequests: { offer: () => Effect.void },
      ...(options?.testHooks === undefined ? {} : { testHooks: options.testHooks }),
    });

    const openSession = (sessionIdSuffix: string) =>
      Effect.gen(function* () {
        const sessionScope = yield* Scope.fork(yield* Effect.scope);
        const session = yield* adapter
          .openSession({
            providerSessionId: ProviderSessionId.make(`ps-${sessionIdSuffix}`),
            threadId: ThreadId.make(`thread-session-${sessionIdSuffix}`),
            modelSelection: DEFAULT_MODEL_SELECTION,
            runtimePolicy: DEFAULT_RUNTIME_POLICY,
          })
          .pipe(Effect.provideService(Scope.Scope, sessionScope));
        const eventQueue = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* session.events.pipe(
          Stream.runForEach((event) => Queue.offer(eventQueue, event)),
          Effect.forkIn(sessionScope),
        );
        const drainEvents = () =>
          Effect.gen(function* () {
            const drained: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
            while (true) {
              const maybe = yield* Queue.poll(eventQueue);
              if (maybe._tag === "None") break;
              drained.push(maybe.value);
            }
            return drained;
          });
        const until = (predicate: (event: ProviderAdapter.ProviderAdapterV2Event) => boolean) =>
          Effect.gen(function* () {
            const collected: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
            while (true) {
              const event = yield* Queue.take(eventQueue);
              collected.push(event);
              if (predicate(event)) return collected;
            }
          });
        return {
          session,
          sessionScope,
          eventQueue,
          drainEvents,
          until,
          close: () => Scope.close(sessionScope, Exit.void),
          latestController: () => controllers.at(-1)!,
        };
      });

    let turnCounter = 0;
    const now = yield* DateTime.now;
    const makeTurn = (
      thread: OrchestrationV2ProviderThread,
      text: string,
      overrides?: Partial<ProviderAdapter.ProviderAdapterV2TurnInput>,
    ): ProviderAdapter.ProviderAdapterV2TurnInput => {
      turnCounter += 1;
      const base = makeTurnInput({
        threadId: thread.appThreadId ?? ThreadId.make("thread-delivery"),
        providerThread: thread,
        instanceId: DEFAULT_MODEL_SELECTION.instanceId,
        runtimePolicy: overrides?.runtimePolicy ?? DEFAULT_RUNTIME_POLICY,
        now,
        ordinal: turnCounter,
        modelSelection: overrides?.modelSelection ?? DEFAULT_MODEL_SELECTION,
        messageText: text,
      });
      return {
        ...base,
        ...overrides,
      };
    };

    return {
      profileDirectory,
      conversationsDir,
      db,
      adapter,
      openSession,
      makeTurn,
      prompts: shared.prompts,
      steers: shared.steers,
      controllers,
      extensionContext: () => extensionContext,
    };
  });
}

function lastUpdatedThread(
  events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>,
): OrchestrationV2ProviderThread {
  const found = events.findLast(
    (
      event,
    ): event is Extract<
      ProviderAdapter.ProviderAdapterV2Event,
      { type: "provider_thread.updated" }
    > => event.type === "provider_thread.updated",
  );
  if (found === undefined) throw new Error("expected provider_thread.updated event");
  return found.providerThread;
}

describe("ACP persistent prompt delivery digests (PR 1)", () => {
  it.effect(
    "I1: omits unchanged context across warm turns, cold reopen, idle runtime exit, clean continuations, leading wake 15 (DONE), and forks",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        let leadingWakeBeforeTurn = false;
        let harnessRef: Effect.Success<ReturnType<typeof makeHarness>> | undefined;

        const harness = yield* makeHarness({
          runtimeHooks: {
            onPrompt: ({ sessionId, prompt, dispatched }) =>
              Effect.gen(function* () {
                if (dispatched !== undefined) yield* Deferred.succeed(dispatched, undefined);
                if (leadingWakeBeforeTurn) {
                  leadingWakeBeforeTurn = false;
                  harnessRef!.db.appendStep(
                    sessionId,
                    PLANNER_RESPONSE,
                    DONE,
                    "leading wake reply",
                  );
                }
                harnessRef!.db.recordCleanPromptTurn(sessionId, prompt);
                return { stopReason: "end_turn" as const };
              }),
            onFork: (sourceSessionId) =>
              Effect.gen(function* () {
                const forkedId = "session-forked";
                yield* fs
                  .copyFile(
                    harnessRef!.db.dbPathFor(sourceSessionId),
                    harnessRef!.db.dbPathFor(forkedId),
                  )
                  .pipe(Effect.orDie);
                harnessRef!.db.nextIdxBySession.set(
                  forkedId,
                  harnessRef!.db.nextIdxBySession.get(sourceSessionId) ?? 0,
                );
                return forkedId;
              }),
          },
          flavorPatch: {
            enablePostSettleContinuation: true,
          },
        });
        harnessRef = harness;

        const appContextA = [{ key: "notes", text: "note-v1" }] as const;
        const appContextAB = [
          { key: "notes", text: "note-v1" },
          { key: "extra", text: "extra-v1" },
        ] as const;

        // Open session 1, Turn 1 on fresh profile (DB missing -> sends all blocks and persists digest).
        const s1 = yield* harness.openSession("1");
        const thread0 = yield* s1.session.ensureThread({
          threadId: ThreadId.make("thread-i1"),
          modelSelection: DEFAULT_MODEL_SELECTION,
          runtimePolicy: DEFAULT_RUNTIME_POLICY,
        });
        const sid = thread0.nativeThreadRef!.nativeId!;

        yield* s1.session.startTurn(
          harness.makeTurn(thread0, "hello 1", { appContext: appContextA }),
        );
        const t1Events = yield* s1.until((e) => e.type === "turn.terminal");
        const p1 = promptTextBlocks(harness.prompts[0]!.prompt);
        assert.include(p1, "<t3_code_instructions>");
        assert.include(p1, "<runtime_info>");
        assert.include(p1, "<external_notes>note-v1</external_notes>");

        const threadAfterT1 = lastUpdatedThread(t1Events);
        const delivery1 = threadAfterT1.nativeMetadata?.acpPromptDelivery;
        assert.isDefined(delivery1);
        assert.equal(delivery1?.stepCursor, 0);
        assert.isDefined(delivery1?.instructionsDigest);
        assert.isDefined(delivery1?.runtimeInstructionsDigest);
        assert.deepEqual(Object.keys(delivery1?.appContext ?? {}), ["notes"]);

        // Turn 2 (warm): omits instructions, runtime info, unchanged notes; sends only new extra key and deep-merges appContext.
        yield* s1.session.startTurn(
          harness.makeTurn(threadAfterT1, "hello 2", { appContext: appContextAB }),
        );
        const t2Events = yield* s1.until((e) => e.type === "turn.terminal");
        const p2 = promptTextBlocks(harness.prompts[1]!.prompt);
        assert.notInclude(p2, "<t3_code_instructions>");
        assert.notInclude(p2, "<runtime_info>");
        assert.notInclude(p2, "<external_notes>");
        assert.include(p2, "<external_extra>extra-v1</external_extra>");

        const threadAfterT2 = lastUpdatedThread(t2Events);
        const delivery2 = threadAfterT2.nativeMetadata?.acpPromptDelivery;
        assert.isDefined(delivery2);
        assert.equal(delivery2?.historyEpoch, delivery1?.historyEpoch);
        assert.isAbove(delivery2!.stepCursor, delivery1!.stepCursor);
        assert.deepEqual(Object.keys(delivery2?.appContext ?? {}).sort(), ["extra", "notes"]);

        // Cold reopen (close session 1, open fresh session 2 with persisted threadAfterT2).
        yield* s1.close();
        const s2 = yield* harness.openSession("2");
        yield* s2.session.resumeThread({
          providerThread: threadAfterT2,
          modelSelection: DEFAULT_MODEL_SELECTION,
          runtimePolicy: DEFAULT_RUNTIME_POLICY,
        });
        // I4: resumeThread emits NO provider_thread.updated.
        assert.deepEqual(
          (yield* s2.drainEvents()).filter((e) => e.type === "provider_thread.updated"),
          [],
        );

        // Turn 3 after cold reopen omits all unchanged context.
        yield* s2.session.startTurn(
          harness.makeTurn(threadAfterT2, "hello 3", { appContext: appContextAB }),
        );
        const t3Events = yield* s2.until((e) => e.type === "turn.terminal");
        const p3 = promptTextBlocks(harness.prompts[2]!.prompt);
        assert.notInclude(p3, "<t3_code_instructions>");
        assert.notInclude(p3, "<runtime_info>");
        assert.notInclude(p3, "<external_notes>");
        assert.notInclude(p3, "<external_extra>");
        const threadAfterT3 = lastUpdatedThread(t3Events);
        assert.isDefined(threadAfterT3.nativeMetadata?.acpPromptDelivery);

        // Idle runtime exit + restart keeps promptDeliveryBySessionId and re-verifies against SQLite.
        yield* s2.latestController().triggerTermination();
        yield* s2.session.startTurn(
          harness.makeTurn(threadAfterT3, "hello 4", { appContext: appContextAB }),
        );
        const t4Events = yield* s2.until((e) => e.type === "turn.terminal");
        const p4 = promptTextBlocks(harness.prompts[3]!.prompt);
        assert.notInclude(p4, "<t3_code_instructions>");
        assert.notInclude(p4, "<runtime_info>");
        assert.notInclude(p4, "<external_notes>");
        const threadAfterT4 = lastUpdatedThread(t4Events);
        const delivery4 = threadAfterT4.nativeMetadata?.acpPromptDelivery;
        assert.isDefined(delivery4);

        // Clean unsteered continuation (promptSequence === 0) with a wake 15 (DONE) preserves digest.
        harness.db.appendStep(sid, PLANNER_RESPONSE, DONE, "background continuation reply");
        yield* s2.session.startTurn(
          harness.makeTurn(threadAfterT4, "", {
            message: {
              messageId: MessageId.make("msg-cont"),
              text: "",
              attachments: [],
              createdBy: "agent",
              creationSource: "provider",
            },
          }),
        );
        const contEvents = yield* s2.until((e) => e.type === "turn.terminal");
        const threadAfterCont = lastUpdatedThread(contEvents);
        assert.deepEqual(threadAfterCont.nativeMetadata?.acpPromptDelivery, delivery4);

        // Turn 5 after clean continuation still verifies cursor and omits unchanged blocks.
        // Also inject a clean leading wake 15 (DONE) between resolvePromptParts and dispatch.
        leadingWakeBeforeTurn = true;
        yield* s2.session.startTurn(
          harness.makeTurn(threadAfterCont, "hello 5", { appContext: appContextAB }),
        );
        const t5Events = yield* s2.until((e) => e.type === "turn.terminal");
        const p5 = promptTextBlocks(harness.prompts[4]!.prompt);
        assert.notInclude(p5, "<t3_code_instructions>");
        assert.notInclude(p5, "<runtime_info>");
        assert.notInclude(p5, "<external_notes>");
        const threadAfterT5 = lastUpdatedThread(t5Events);
        assert.isDefined(threadAfterT5.nativeMetadata?.acpPromptDelivery);

        // Turn 6 confirms Turn 5's digest persisted cleanly despite the leading wake 15 (DONE).
        yield* s2.session.startTurn(
          harness.makeTurn(threadAfterT5, "hello 6", { appContext: appContextAB }),
        );
        yield* s2.until((e) => e.type === "turn.terminal");
        const p6 = promptTextBlocks(harness.prompts[5]!.prompt);
        assert.notInclude(p6, "<t3_code_instructions>");
        assert.notInclude(p6, "<runtime_info>");

        // Forked session from a compacted DB sees before = present with matching epoch.
        harness.db.appendStep(sid, CHECKPOINT, DONE, "checkpoint before fork");
        const forkedThread = yield* s2.session.forkThread({
          sourceProviderThread: threadAfterT5,
          targetThreadId: ThreadId.make("thread-fork"),
        });
        assert.isUndefined(forkedThread.nativeMetadata?.acpPromptDelivery);
        yield* s2.session.startTurn(
          harness.makeTurn(forkedThread, "fork turn 1", { appContext: appContextA }),
        );
        const fork1Events = yield* s2.until((e) => e.type === "turn.terminal");
        const pFork1 = promptTextBlocks(harness.prompts[6]!.prompt);
        assert.include(pFork1, "<t3_code_instructions>");
        const threadAfterFork1 = lastUpdatedThread(fork1Events);
        assert.isDefined(threadAfterFork1.nativeMetadata?.acpPromptDelivery);

        yield* s2.session.startTurn(
          harness.makeTurn(threadAfterFork1, "fork turn 2", { appContext: appContextA }),
        );
        yield* s2.until((e) => e.type === "turn.terminal");
        const pFork2 = promptTextBlocks(harness.prompts[7]!.prompt);
        assert.notInclude(pFork2, "<t3_code_instructions>");
        assert.notInclude(pFork2, "<runtime_info>");
        assert.notInclude(pFork2, "<external_notes>");
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "I2: resends on mode/model/appContext changes, silent compaction, out-of-band compaction, slash commands, failures, error status, rollback, wake 14, prefix rewind, and unreadable DB",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        let nextPromptMode:
          | "clean"
          | "error"
          | "mid-turn-compaction"
          | "hidden-db-error"
          | "rewind-prefix" = "clean";
        let harnessRef: Effect.Success<ReturnType<typeof makeHarness>> | undefined;

        const harness = yield* makeHarness({
          runtimeHooks: {
            onPrompt: ({ sessionId, prompt, dispatched }) =>
              Effect.gen(function* () {
                if (dispatched !== undefined) yield* Deferred.succeed(dispatched, undefined);
                const mode = nextPromptMode;
                nextPromptMode = "clean";
                if (mode === "error") {
                  return { stopReason: "error" as const };
                }
                if (mode === "hidden-db-error") {
                  harnessRef!.db.appendStep(sessionId, USER_INPUT, DONE, promptTextBlocks(prompt));
                  harnessRef!.db.appendStep(
                    sessionId,
                    ERROR_MESSAGE,
                    DONE,
                    "Error 500, Message: boom, Status: INTERNAL",
                  );
                  return { stopReason: "end_turn" as const };
                }
                if (mode === "mid-turn-compaction") {
                  harnessRef!.db.recordCleanPromptTurn(sessionId, prompt);
                  harnessRef!.db.appendStep(sessionId, CHECKPOINT, DONE, "mid-turn compaction");
                  return { stopReason: "end_turn" as const };
                }
                if (mode === "rewind-prefix") {
                  // Mutate the latest post-boundary USER_INPUT row before this turn finishes so prefixMatches is false.
                  harnessRef!.db.withDb(sessionId, (db) => {
                    db.prepare(
                      "UPDATE steps SET step_payload = ? WHERE idx = (SELECT MAX(idx) FROM steps WHERE step_type = 14)",
                    ).run(Buffer.from("mutated-history"));
                  });
                  harnessRef!.db.recordCleanPromptTurn(sessionId, prompt);
                  return { stopReason: "end_turn" as const };
                }
                harnessRef!.db.recordCleanPromptTurn(sessionId, prompt);
                return { stopReason: "end_turn" as const };
              }),
          },
        });
        harnessRef = harness;

        const s1 = yield* harness.openSession("i2");
        const thread0 = yield* s1.session.ensureThread({
          threadId: ThreadId.make("thread-i2"),
          modelSelection: DEFAULT_MODEL_SELECTION,
          runtimePolicy: DEFAULT_RUNTIME_POLICY,
        });
        const sid = thread0.nativeThreadRef!.nativeId!;
        const notesV1 = [{ key: "notes", text: "v1" }] as const;
        const notesV2 = [{ key: "notes", text: "v2" }] as const;

        // Turn 1 establishes baseline digest.
        yield* s1.session.startTurn(harness.makeTurn(thread0, "t1", { appContext: notesV1 }));
        let thread = lastUpdatedThread(yield* s1.until((e) => e.type === "turn.terminal"));
        assert.isDefined(thread.nativeMetadata?.acpPromptDelivery);

        // Mode change (plan) resends only instructions, not runtime info or notes.
        yield* s1.session.startTurn(
          harness.makeTurn(thread, "t2 plan", {
            appContext: notesV1,
            runtimePolicy: { ...DEFAULT_RUNTIME_POLICY, interactionMode: "plan" },
          }),
        );
        thread = lastUpdatedThread(yield* s1.until((e) => e.type === "turn.terminal"));
        const pPlan = promptTextBlocks(harness.prompts.at(-1)!.prompt);
        assert.include(pPlan, "## T3 Code interaction mode: Plan");
        assert.notInclude(pPlan, "<runtime_info>");
        assert.notInclude(pPlan, "<external_notes>");

        // Model change resends only runtime info; appContext text change resends only notes.
        yield* s1.session.startTurn(
          harness.makeTurn(thread, "t3 flash+v2", {
            appContext: notesV2,
            modelSelection: { ...DEFAULT_MODEL_SELECTION, model: "gemini-3-flash" },
            runtimePolicy: { ...DEFAULT_RUNTIME_POLICY, interactionMode: "plan" },
          }),
        );
        thread = lastUpdatedThread(yield* s1.until((e) => e.type === "turn.terminal"));
        const pFlash = promptTextBlocks(harness.prompts.at(-1)!.prompt);
        assert.notInclude(pFlash, "<t3_code_instructions>");
        assert.include(pFlash, "<runtime_info>");
        assert.include(pFlash, "<external_notes>v2</external_notes>");

        // Non-compaction step_type = 5 does NOT invalidate digest.
        harness.db.appendStep(sid, 5, DONE, "not a compaction");
        yield* s1.session.startTurn(
          harness.makeTurn(thread, "t4 after type 5", {
            appContext: notesV2,
            modelSelection: { ...DEFAULT_MODEL_SELECTION, model: "gemini-3-flash" },
            runtimePolicy: { ...DEFAULT_RUNTIME_POLICY, interactionMode: "plan" },
          }),
        );
        thread = lastUpdatedThread(yield* s1.until((e) => e.type === "turn.terminal"));
        assert.notInclude(
          promptTextBlocks(harness.prompts.at(-1)!.prompt),
          "<t3_code_instructions>",
        );

        // Silent SQLite compaction via status = 5 (CLEARED) forces full resend.
        harness.db.appendStep(sid, 8, CLEARED, "cleared");
        yield* s1.session.startTurn(
          harness.makeTurn(thread, "t5 after cleared", {
            appContext: notesV2,
            modelSelection: { ...DEFAULT_MODEL_SELECTION, model: "gemini-3-flash" },
            runtimePolicy: { ...DEFAULT_RUNTIME_POLICY, interactionMode: "plan" },
          }),
        );
        thread = lastUpdatedThread(yield* s1.until((e) => e.type === "turn.terminal"));
        const pCleared = promptTextBlocks(harness.prompts.at(-1)!.prompt);
        assert.include(pCleared, "<t3_code_instructions>");
        assert.include(pCleared, "<runtime_info>");
        assert.include(pCleared, "<external_notes>v2</external_notes>");
        assert.isDefined(thread.nativeMetadata?.acpPromptDelivery);

        // Mid-turn silent compaction causes finalizeTurn to fail closed (omit acpPromptDelivery).
        nextPromptMode = "mid-turn-compaction";
        yield* s1.session.startTurn(
          harness.makeTurn(thread, "t6 mid-turn compaction", {
            appContext: notesV2,
            modelSelection: { ...DEFAULT_MODEL_SELECTION, model: "gemini-3-flash" },
            runtimePolicy: { ...DEFAULT_RUNTIME_POLICY, interactionMode: "plan" },
          }),
        );
        thread = lastUpdatedThread(yield* s1.until((e) => e.type === "turn.terminal"));
        assert.isUndefined(thread.nativeMetadata?.acpPromptDelivery);

        // Next turn resends all blocks and recovers verified digest.
        yield* s1.session.startTurn(
          harness.makeTurn(thread, "t7 recover", {
            appContext: notesV2,
            modelSelection: { ...DEFAULT_MODEL_SELECTION, model: "gemini-3-flash" },
            runtimePolicy: { ...DEFAULT_RUNTIME_POLICY, interactionMode: "plan" },
          }),
        );
        thread = lastUpdatedThread(yield* s1.until((e) => e.type === "turn.terminal"));
        assert.include(promptTextBlocks(harness.prompts.at(-1)!.prompt), "<t3_code_instructions>");
        assert.isDefined(thread.nativeMetadata?.acpPromptDelivery);

        // Out-of-band markSessionCompacted emits NO provider_thread.updated and forces resend.
        yield* s1.drainEvents();
        yield* harness.extensionContext()!.markSessionCompacted(sid);
        assert.deepEqual(
          (yield* s1.drainEvents()).filter((e) => e.type === "provider_thread.updated"),
          [],
        );
        yield* s1.session.startTurn(
          harness.makeTurn(thread, "t8 after markSessionCompacted", {
            appContext: notesV2,
            modelSelection: { ...DEFAULT_MODEL_SELECTION, model: "gemini-3-flash" },
            runtimePolicy: { ...DEFAULT_RUNTIME_POLICY, interactionMode: "plan" },
          }),
        );
        thread = lastUpdatedThread(yield* s1.until((e) => e.type === "turn.terminal"));
        assert.include(promptTextBlocks(harness.prompts.at(-1)!.prompt), "<t3_code_instructions>");
        assert.isDefined(thread.nativeMetadata?.acpPromptDelivery);

        // Native slash command never attaches notes and fails closed so the next normal turn resends once.
        yield* s1.session.startTurn(
          harness.makeTurn(thread, "/status", {
            appContext: notesV2,
            modelSelection: { ...DEFAULT_MODEL_SELECTION, model: "gemini-3-flash" },
            runtimePolicy: { ...DEFAULT_RUNTIME_POLICY, interactionMode: "plan" },
          }),
        );
        thread = lastUpdatedThread(yield* s1.until((e) => e.type === "turn.terminal"));
        const pSlash = promptTextBlocks(harness.prompts.at(-1)!.prompt);
        assert.equal(pSlash, "/status");
        assert.isUndefined(thread.nativeMetadata?.acpPromptDelivery);

        yield* s1.session.startTurn(
          harness.makeTurn(thread, "t9 after slash", {
            appContext: notesV2,
            modelSelection: { ...DEFAULT_MODEL_SELECTION, model: "gemini-3-flash" },
            runtimePolicy: { ...DEFAULT_RUNTIME_POLICY, interactionMode: "plan" },
          }),
        );
        thread = lastUpdatedThread(yield* s1.until((e) => e.type === "turn.terminal"));
        assert.include(promptTextBlocks(harness.prompts.at(-1)!.prompt), "<t3_code_instructions>");
        assert.isDefined(thread.nativeMetadata?.acpPromptDelivery);

        // Wake-appended USER_INPUT (14) invalidates verifyCursor and forces resend.
        harness.db.appendStep(sid, USER_INPUT, DONE, "wake injected prompt");
        harness.db.appendStep(sid, PLANNER_RESPONSE, DONE, "wake reply");
        yield* s1.session.startTurn(
          harness.makeTurn(thread, "t10 after wake 14", {
            appContext: notesV2,
            modelSelection: { ...DEFAULT_MODEL_SELECTION, model: "gemini-3-flash" },
            runtimePolicy: { ...DEFAULT_RUNTIME_POLICY, interactionMode: "plan" },
          }),
        );
        thread = lastUpdatedThread(yield* s1.until((e) => e.type === "turn.terminal"));
        assert.include(promptTextBlocks(harness.prompts.at(-1)!.prompt), "<t3_code_instructions>");
        assert.isDefined(thread.nativeMetadata?.acpPromptDelivery);

        // Mutated earlier USER_INPUT flips prefixMatches -> false so reused digests are dropped (nothing sent => null).
        nextPromptMode = "rewind-prefix";
        yield* s1.session.startTurn(
          harness.makeTurn(thread, "t11 rewind prefix", {
            appContext: notesV2,
            modelSelection: { ...DEFAULT_MODEL_SELECTION, model: "gemini-3-flash" },
            runtimePolicy: { ...DEFAULT_RUNTIME_POLICY, interactionMode: "plan" },
          }),
        );
        thread = lastUpdatedThread(yield* s1.until((e) => e.type === "turn.terminal"));
        assert.isUndefined(thread.nativeMetadata?.acpPromptDelivery);

        // Turn failure (stopReason: error) clears digest; hidden DB error also clears digest.
        yield* s1.session.startTurn(
          harness.makeTurn(thread, "t12 re-establish", {
            appContext: notesV2,
            modelSelection: { ...DEFAULT_MODEL_SELECTION, model: "gemini-3-flash" },
            runtimePolicy: { ...DEFAULT_RUNTIME_POLICY, interactionMode: "plan" },
          }),
        );
        thread = lastUpdatedThread(yield* s1.until((e) => e.type === "turn.terminal"));
        assert.isDefined(thread.nativeMetadata?.acpPromptDelivery);

        nextPromptMode = "error";
        yield* s1.session.startTurn(
          harness.makeTurn(thread, "t13 fail", {
            appContext: notesV2,
            modelSelection: { ...DEFAULT_MODEL_SELECTION, model: "gemini-3-flash" },
            runtimePolicy: { ...DEFAULT_RUNTIME_POLICY, interactionMode: "plan" },
          }),
        );
        thread = lastUpdatedThread(yield* s1.until((e) => e.type === "turn.terminal"));
        assert.isUndefined(thread.nativeMetadata?.acpPromptDelivery);

        yield* s1.session.startTurn(
          harness.makeTurn(thread, "t13b re-establish", {
            appContext: notesV2,
            modelSelection: { ...DEFAULT_MODEL_SELECTION, model: "gemini-3-flash" },
            runtimePolicy: { ...DEFAULT_RUNTIME_POLICY, interactionMode: "plan" },
          }),
        );
        thread = lastUpdatedThread(yield* s1.until((e) => e.type === "turn.terminal"));
        assert.isDefined(thread.nativeMetadata?.acpPromptDelivery);

        nextPromptMode = "hidden-db-error";
        yield* s1.session.startTurn(
          harness.makeTurn(thread, "t13c hidden db error", {
            appContext: notesV2,
            modelSelection: { ...DEFAULT_MODEL_SELECTION, model: "gemini-3-flash" },
            runtimePolicy: { ...DEFAULT_RUNTIME_POLICY, interactionMode: "plan" },
          }),
        );
        thread = lastUpdatedThread(yield* s1.until((e) => e.type === "turn.terminal"));
        assert.isUndefined(thread.nativeMetadata?.acpPromptDelivery);

        // Re-establish then test rollbackThread strips acpPromptDelivery and emits no provider_thread.updated.
        yield* s1.session.startTurn(
          harness.makeTurn(thread, "t14 before rollback", {
            appContext: notesV2,
            modelSelection: { ...DEFAULT_MODEL_SELECTION, model: "gemini-3-flash" },
            runtimePolicy: { ...DEFAULT_RUNTIME_POLICY, interactionMode: "plan" },
          }),
        );
        thread = lastUpdatedThread(yield* s1.until((e) => e.type === "turn.terminal"));
        assert.isDefined(thread.nativeMetadata?.acpPromptDelivery);

        yield* s1.drainEvents();
        const rolledBack = yield* s1.session.rollbackThread({
          providerThread: thread,
          providerThreadTurns: [],
          target: {
            type: "thread_start",
            checkpointId: CheckpointId.make("cp-1"),
            appRunOrdinal: 0,
          },
        });
        assert.isUndefined(rolledBack.providerThread.nativeMetadata?.acpPromptDelivery);
        assert.equal(rolledBack.providerThread.nativeMetadata?.itemIdentityVersion, 2);
        assert.deepEqual(
          (yield* s1.drainEvents()).filter((e) => e.type === "provider_thread.updated"),
          [],
        );

        // Corrupt/unreadable DB fails closed (never saves baseline, always resends).
        const rbSid = rolledBack.providerThread.nativeThreadRef!.nativeId!;
        yield* fs.writeFileString(harness.db.dbPathFor(rbSid), "corrupt-not-sqlite");
        yield* s1.session.startTurn(
          harness.makeTurn(rolledBack.providerThread, "t15 unreadable", { appContext: notesV2 }),
        );
        const afterUnreadable = lastUpdatedThread(
          yield* s1.until((e) => e.type === "turn.terminal"),
        );
        assert.include(promptTextBlocks(harness.prompts.at(-1)!.prompt), "<t3_code_instructions>");
        assert.isUndefined(afterUnreadable.nativeMetadata?.acpPromptDelivery);

        // Cold reopen with providerThread.status === "error" never seeds acpPromptDelivery.
        yield* s1.close();
        const s2 = yield* harness.openSession("i2-error-status");
        yield* s2.session.startTurn(
          harness.makeTurn({ ...thread, status: "error" }, "t16 from error thread", {
            appContext: notesV2,
            modelSelection: { ...DEFAULT_MODEL_SELECTION, model: "gemini-3-flash" },
            runtimePolicy: { ...DEFAULT_RUNTIME_POLICY, interactionMode: "plan" },
          }),
        );
        yield* s2.until((e) => e.type === "turn.terminal");
        assert.include(promptTextBlocks(harness.prompts.at(-1)!.prompt), "<t3_code_instructions>");
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "I2 (concurrency): steerWithPrompt invalidates synchronously and respects !isNativeSlashCommand; interruptTurn respects threadStateFinalized cutoff",
    () =>
      Effect.gen(function* () {
        let holdFirstPrompt: Deferred.Deferred<void> | undefined;
        let firstPromptEntered: Deferred.Deferred<void> | undefined;
        let releaseFirstOnNextPrompt = false;
        let verifyPromptGate:
          | { readonly reached: Deferred.Deferred<void>; readonly release: Deferred.Deferred<void> }
          | undefined;
        let harnessRef: Effect.Success<ReturnType<typeof makeHarness>> | undefined;

        const harness = yield* makeHarness({
          runtimeHooks: {
            onPrompt: ({ sessionId, prompt, dispatched }) =>
              Effect.gen(function* () {
                if (dispatched !== undefined) yield* Deferred.succeed(dispatched, undefined);
                if (holdFirstPrompt !== undefined) {
                  const gate = holdFirstPrompt;
                  holdFirstPrompt = undefined;
                  releaseFirstOnNextPrompt = true;
                  if (firstPromptEntered !== undefined) {
                    yield* Deferred.succeed(firstPromptEntered, undefined);
                  }
                  yield* Deferred.await(gate);
                  harnessRef!.db.recordCleanPromptTurn(sessionId, prompt);
                  return { stopReason: "end_turn" as const };
                }
                if (releaseFirstOnNextPrompt) {
                  releaseFirstOnNextPrompt = false;
                }
                harnessRef!.db.recordCleanPromptTurn(sessionId, prompt);
                return { stopReason: "end_turn" as const };
              }),
          },
          wrapFlavor: (flavor) => ({
            ...flavor,
            readPromptHistoryEpoch: (sessionId, mode) =>
              Effect.gen(function* () {
                if (mode?.kind === "verifyPrompt" && verifyPromptGate !== undefined) {
                  const gate = verifyPromptGate;
                  verifyPromptGate = undefined;
                  yield* Deferred.succeed(gate.reached, undefined);
                  yield* Deferred.await(gate.release);
                }
                return yield* flavor.readPromptHistoryEpoch!(sessionId, mode);
              }),
          }),
        });
        harnessRef = harness;

        const s1 = yield* harness.openSession("race");
        const thread0 = yield* s1.session.ensureThread({
          threadId: ThreadId.make("thread-race"),
          modelSelection: DEFAULT_MODEL_SELECTION,
          runtimePolicy: DEFAULT_RUNTIME_POLICY,
        });
        const notes = [{ key: "notes", text: "n1" }] as const;

        // Establish Turn 1 digest.
        yield* s1.session.startTurn(harness.makeTurn(thread0, "t1", { appContext: notes }));
        let thread = lastUpdatedThread(yield* s1.until((e) => e.type === "turn.terminal"));
        assert.isDefined(thread.nativeMetadata?.acpPromptDelivery);

        // Turn 2: steer with non-slash message sends all appContext and prevents digest persistence.
        const gate2 = yield* Deferred.make<void>();
        holdFirstPrompt = gate2;
        firstPromptEntered = yield* Deferred.make<void>();
        yield* s1.session.startTurn(harness.makeTurn(thread, "t2 steered", { appContext: notes }));
        const t2StartEvents = yield* s1.until((e) => e.type === "provider_turn.updated");
        const t2TurnId = (
          t2StartEvents.find((e) => e.type === "provider_turn.updated") as Extract<
            ProviderAdapter.ProviderAdapterV2Event,
            { type: "provider_turn.updated" }
          >
        ).providerTurn.id;
        yield* Deferred.await(firstPromptEntered);

        yield* s1.session.steerTurn!({
          threadId: thread.appThreadId!,
          runId: RunId.make("run-steer"),
          providerThread: thread,
          providerTurnId: t2TurnId,
          message: {
            messageId: MessageId.make("msg-steer"),
            text: "redirect",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
          appContext: notes,
        });
        yield* Deferred.succeed(gate2, undefined);
        const t2EndEvents = yield* s1.until((e) => e.type === "turn.terminal");
        const steeredPrompt = promptTextBlocks(harness.prompts.at(-1)!.prompt);
        assert.include(steeredPrompt, "<external_notes>n1</external_notes>");
        thread = lastUpdatedThread(t2EndEvents);
        assert.isUndefined(thread.nativeMetadata?.acpPromptDelivery);

        // Turn 3 recovers digest; also verify slash steer omits appContext.
        const gate3 = yield* Deferred.make<void>();
        holdFirstPrompt = gate3;
        firstPromptEntered = yield* Deferred.make<void>();
        yield* s1.session.startTurn(
          harness.makeTurn(thread, "t3 slash steer", { appContext: notes }),
        );
        const t3StartEvents = yield* s1.until((e) => e.type === "provider_turn.updated");
        const t3TurnId = (
          t3StartEvents.find((e) => e.type === "provider_turn.updated") as Extract<
            ProviderAdapter.ProviderAdapterV2Event,
            { type: "provider_turn.updated" }
          >
        ).providerTurn.id;
        yield* Deferred.await(firstPromptEntered);
        yield* s1.session.steerTurn!({
          threadId: thread.appThreadId!,
          runId: RunId.make("run-slash-steer"),
          providerThread: thread,
          providerTurnId: t3TurnId,
          message: {
            messageId: MessageId.make("msg-slash-steer"),
            text: "/status",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
          appContext: notes,
        });
        yield* Deferred.succeed(gate3, undefined);
        thread = lastUpdatedThread(yield* s1.until((e) => e.type === "turn.terminal"));
        assert.notInclude(promptTextBlocks(harness.prompts.at(-1)!.prompt), "<external_notes>");
        assert.isUndefined(thread.nativeMetadata?.acpPromptDelivery);

        // Turn 4: interruptTurn arrives while finalizeTurn awaits verifyPrompt (before threadStateFinalized) -> omits digest.
        const reachedBeforeCutoff = yield* Deferred.make<void>();
        const releaseBeforeCutoff = yield* Deferred.make<void>();
        verifyPromptGate = { reached: reachedBeforeCutoff, release: releaseBeforeCutoff };
        yield* s1.session.startTurn(
          harness.makeTurn(thread, "t4 stop before cutoff", { appContext: notes }),
        );
        const t4Start = yield* s1.until((e) => e.type === "provider_turn.updated");
        const t4TurnId = (
          t4Start.find((e) => e.type === "provider_turn.updated") as Extract<
            ProviderAdapter.ProviderAdapterV2Event,
            { type: "provider_turn.updated" }
          >
        ).providerTurn.id;
        yield* Deferred.await(reachedBeforeCutoff);

        const interruptFiber = yield* s1.session
          .interruptTurn({
            providerThread: thread,
            providerTurnId: t4TurnId,
          })
          .pipe(Effect.forkChild);
        // Yield once so interruptTurn runs its pre-permit synchronous check before releasing verifyPrompt.
        yield* Effect.yieldNow;
        yield* Deferred.succeed(releaseBeforeCutoff, undefined);
        const t4End = yield* s1.until((e) => e.type === "turn.terminal");
        yield* Fiber.join(interruptFiber);
        thread = lastUpdatedThread(t4End);
        assert.isUndefined(thread.nativeMetadata?.acpPromptDelivery);

        // Turn 5: clean completion sets threadStateFinalized = true; a late Stop afterwards preserves the verified digest.
        yield* s1.session.startTurn(harness.makeTurn(thread, "t5 clean", { appContext: notes }));
        const t5Start = yield* s1.until((e) => e.type === "provider_turn.updated");
        const t5TurnId = (
          t5Start.find((e) => e.type === "provider_turn.updated") as Extract<
            ProviderAdapter.ProviderAdapterV2Event,
            { type: "provider_turn.updated" }
          >
        ).providerTurn.id;
        const t5End = yield* s1.until((e) => e.type === "turn.terminal");
        thread = lastUpdatedThread(t5End);
        assert.isDefined(thread.nativeMetadata?.acpPromptDelivery);

        yield* s1.session.interruptTurn({
          providerThread: thread,
          providerTurnId: t5TurnId,
        });
        // Turn 6 proves the verified digest from Turn 5 remained intact.
        yield* s1.session.startTurn(
          harness.makeTurn(thread, "t6 after late stop", { appContext: notes }),
        );
        yield* s1.until((e) => e.type === "turn.terminal");
        assert.notInclude(
          promptTextBlocks(harness.prompts.at(-1)!.prompt),
          "<t3_code_instructions>",
        );
        // Also verify flavor.steering (native steer path) on an opted-in flavor.
        const nativeSteers: Array<string> = [];
        let nativeHold: Deferred.Deferred<void> | undefined;
        let nativeEntered: Deferred.Deferred<void> | undefined;
        let nativeHarnessRef: Effect.Success<ReturnType<typeof makeHarness>> | undefined;
        const nativeHarness = yield* makeHarness({
          runtimeHooks: {
            onPrompt: ({ sessionId, prompt, dispatched }) =>
              Effect.gen(function* () {
                if (dispatched !== undefined) yield* Deferred.succeed(dispatched, undefined);
                if (nativeEntered !== undefined) yield* Deferred.succeed(nativeEntered, undefined);
                if (nativeHold !== undefined) {
                  const gate = nativeHold;
                  nativeHold = undefined;
                  yield* Deferred.await(gate);
                }
                nativeHarnessRef!.db.recordCleanPromptTurn(sessionId, prompt);
                return { stopReason: "end_turn" as const };
              }),
          },
          flavorPatch: {
            steersWithPrompt: () => false,
            steering: {
              send: (_runtime, _sid, text) =>
                Effect.sync(() => {
                  nativeSteers.push(text);
                  return undefined;
                }),
            },
          },
        });
        nativeHarnessRef = nativeHarness;
        const sn = yield* nativeHarness.openSession("native-steer");
        const tn0 = yield* sn.session.ensureThread({
          threadId: ThreadId.make("thread-native-steer"),
          modelSelection: DEFAULT_MODEL_SELECTION,
          runtimePolicy: DEFAULT_RUNTIME_POLICY,
        });
        nativeHold = yield* Deferred.make<void>();
        nativeEntered = yield* Deferred.make<void>();
        const nativeGate = nativeHold;
        yield* sn.session.startTurn(nativeHarness.makeTurn(tn0, "ns1", { appContext: notes }));
        const nsStart = yield* sn.until((e) => e.type === "provider_turn.updated");
        const nsTurnId = (
          nsStart.find((e) => e.type === "provider_turn.updated") as Extract<
            ProviderAdapter.ProviderAdapterV2Event,
            { type: "provider_turn.updated" }
          >
        ).providerTurn.id;
        yield* Deferred.await(nativeEntered);
        yield* sn.session.steerTurn!({
          threadId: tn0.appThreadId!,
          runId: RunId.make("run-ns-steer"),
          providerThread: tn0,
          providerTurnId: nsTurnId,
          message: {
            messageId: MessageId.make("msg-ns-steer"),
            text: "native redirect",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
          appContext: notes,
        });
        yield* sn.session.steerTurn!({
          threadId: tn0.appThreadId!,
          runId: RunId.make("run-ns-slash"),
          providerThread: tn0,
          providerTurnId: nsTurnId,
          message: {
            messageId: MessageId.make("msg-ns-slash"),
            text: "/status",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
          appContext: notes,
        });
        yield* Deferred.succeed(nativeGate, undefined);
        const nsEnd = yield* sn.until((e) => e.type === "turn.terminal");
        assert.include(nativeSteers[0]!, "<external_notes>n1</external_notes>");
        assert.notInclude(nativeSteers[1]!, "<external_notes>");
        assert.isUndefined(lastUpdatedThread(nsEnd).nativeMetadata?.acpPromptDelivery);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "I3: non-opted-in flavors keep legacy delivery maps and never strip or overlay acpPromptDelivery",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeHarness({ optedIn: false });
        const s1 = yield* harness.openSession("i3");
        const thread0 = yield* s1.session.ensureThread({
          threadId: ThreadId.make("thread-i3"),
          modelSelection: DEFAULT_MODEL_SELECTION,
          runtimePolicy: DEFAULT_RUNTIME_POLICY,
        });
        const notes = [{ key: "notes", text: "legacy-note" }] as const;

        // Turn 1 sends instructions/runtime/appContext with NO SQLite DB written.
        yield* s1.session.startTurn(harness.makeTurn(thread0, "legacy 1", { appContext: notes }));
        const t1Events = yield* s1.until((e) => e.type === "turn.terminal");
        const thread1 = lastUpdatedThread(t1Events);
        assert.include(promptTextBlocks(harness.prompts[0]!.prompt), "<t3_code_instructions>");
        assert.isUndefined(thread1.nativeMetadata?.acpPromptDelivery);

        // Turn 2 omits instructions/runtime/appContext using legacy in-memory maps despite no DB.
        yield* s1.session.startTurn(harness.makeTurn(thread1, "legacy 2", { appContext: notes }));
        yield* s1.until((e) => e.type === "turn.terminal");
        const p2 = promptTextBlocks(harness.prompts[1]!.prompt);
        assert.notInclude(p2, "<t3_code_instructions>");
        assert.notInclude(p2, "<runtime_info>");
        assert.notInclude(p2, "<external_notes>");

        // If metadata carries acpPromptDelivery on a non-opted-in flavor, rollbackThread does not strip it.
        const syntheticDelivery = {
          historyEpoch: "1:2:-1:0",
          stepCursor: 0,
          historyDigest: "abc",
        } as const;
        const rolledBack = yield* s1.session.rollbackThread({
          providerThread: {
            ...thread1,
            nativeMetadata: { itemIdentityVersion: 2, acpPromptDelivery: syntheticDelivery },
          },
          providerThreadTurns: [],
          target: {
            type: "thread_start",
            checkpointId: CheckpointId.make("cp-legacy"),
            appRunOrdinal: 0,
          },
        });
        assert.deepEqual(
          rolledBack.providerThread.nativeMetadata?.acpPromptDelivery,
          syntheticDelivery,
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "I4: atomic metadata overlay preserves itemIdentityVersion/titles/digests, defers start-turn usage, orders finalizeTurn ahead of sessionScoped, and preserves error status",
    () =>
      Effect.gen(function* () {
        let verifyCursorGate:
          | { readonly reached: Deferred.Deferred<void>; readonly release: Deferred.Deferred<void> }
          | undefined;
        let verifyPromptGate:
          | { readonly reached: Deferred.Deferred<void>; readonly release: Deferred.Deferred<void> }
          | undefined;
        let nextTurnBroken = false;
        let emitNativeChildOnPrompt = false;
        let harnessRef: Effect.Success<ReturnType<typeof makeHarness>> | undefined;

        let pendingReplyOnce = true;
        const deferredFinalizeScheduled = yield* Deferred.make<void>();
        const harness = yield* makeHarness({
          testHooks: {
            onDeferredFinalizeScheduled: () =>
              Deferred.succeed(deferredFinalizeScheduled, undefined).pipe(Effect.asVoid),
          },
          runtimeHooks: {
            onPrompt: ({ sessionId, prompt, sendUpdate, dispatched }) =>
              Effect.gen(function* () {
                if (dispatched !== undefined) yield* Deferred.succeed(dispatched, undefined);
                if (emitNativeChildOnPrompt) {
                  emitNativeChildOnPrompt = false;
                  // Pre-record child title before child providerThread is created.
                  yield* sendUpdate({
                    sessionId: "child-session-1",
                    update: { sessionUpdate: "session_info_update", title: "Pre-recorded Child" },
                  });
                  yield* sendUpdate({
                    sessionId,
                    update: {
                      sessionUpdate: "tool_call",
                      toolCallId: "call_swarm_child",
                      kind: "other",
                      title: "swarm add",
                      status: "completed",
                      rawInput: { action: "add", name: "worker-1", brief: "do work" },
                      rawOutput: { childSessionId: "child-session-1" },
                    },
                  });
                }
                if (nextTurnBroken) {
                  nextTurnBroken = false;
                  harnessRef!.db.appendStep(sessionId, USER_INPUT, DONE, promptTextBlocks(prompt));
                  harnessRef!.db.appendStep(
                    sessionId,
                    ERROR_MESSAGE,
                    DONE,
                    'Error 400, Message: {"type":"error","error":{"type":"invalid_request_error","message":"messages.1.content.0.thinking.signature: Field required"}}, Status: INVALID_ARGUMENT, Details: []',
                  );
                  return { stopReason: "end_turn" as const };
                }
                harnessRef!.db.recordCleanPromptTurn(sessionId, prompt);
                return { stopReason: "end_turn" as const };
              }),
          },
          wrapFlavor: (flavor) => ({
            ...flavor,
            deferFinalizeForBackgroundWork: true,
            extractSubagentUpdate: (toolCall) =>
              toolCall.toolCallId === "call_swarm_child"
                ? {
                    nativeTaskId: toolCall.toolCallId,
                    prompt: "do work",
                    title: "worker-1",
                    status: "running" as const,
                    childSessionId: "child-session-1",
                    model: null,
                    result: null,
                  }
                : undefined,
            hasPendingReply: () =>
              Effect.sync(() => {
                if (!pendingReplyOnce) return false;
                pendingReplyOnce = false;
                return true;
              }),
            subagentsOutlivingPrompt: () => Effect.succeed([]),
            readPromptHistoryEpoch: (sessionId, mode) =>
              Effect.gen(function* () {
                if (mode?.kind === "verifyCursor" && verifyCursorGate !== undefined) {
                  const gate = verifyCursorGate;
                  verifyCursorGate = undefined;
                  yield* Deferred.succeed(gate.reached, undefined);
                  yield* Deferred.await(gate.release);
                }
                if (mode?.kind === "verifyPrompt" && verifyPromptGate !== undefined) {
                  const gate = verifyPromptGate;
                  verifyPromptGate = undefined;
                  yield* Deferred.succeed(gate.reached, undefined);
                  yield* Deferred.await(gate.release);
                }
                return yield* flavor.readPromptHistoryEpoch!(sessionId, mode);
              }),
          }),
        });
        harnessRef = harness;

        const s1 = yield* harness.openSession("i4");
        const thread0 = yield* s1.session.ensureThread({
          threadId: ThreadId.make("thread-i4"),
          modelSelection: DEFAULT_MODEL_SELECTION,
          runtimePolicy: DEFAULT_RUNTIME_POLICY,
        });
        const sid = thread0.nativeThreadRef!.nativeId!;

        // Turn 1 with native child creation + session_info_update + usage_update during deferred finalizeTurn.
        // Hold turn open with an outliving command, then complete the command so scheduleDeferredFinalize runs finalizeTurn outside runtimeCallbackPermit.
        emitNativeChildOnPrompt = true;
        const finReached = yield* Deferred.make<void>();
        const finRelease = yield* Deferred.make<void>();
        verifyPromptGate = { reached: finReached, release: finRelease };

        yield* s1.session.startTurn(harness.makeTurn(thread0, "t1 i4"));
        const t1PrefixEvents = yield* s1.until(
          (e) =>
            e.type === "provider_thread.updated" &&
            e.providerThread.nativeThreadRef?.nativeId === "child-session-1",
        );
        yield* Deferred.await(deferredFinalizeScheduled);
        yield* Effect.yieldNow;
        yield* TestClock.adjust("3 minutes");
        yield* Deferred.await(finReached);

        // Emit usage_update and session_info_update concurrently while live.finalized && !live.threadStateFinalized.
        yield* s1.latestController().sendUpdate({
          sessionId: sid,
          update: { sessionUpdate: "usage_update", used: 7777, size: 100000 },
        });
        yield* s1.latestController().sendUpdate({
          sessionId: sid,
          update: { sessionUpdate: "session_info_update", title: "Root Title" },
        });
        yield* Deferred.succeed(finRelease, undefined);

        const t1Events = [
          ...t1PrefixEvents,
          ...(yield* s1.until((e) => e.type === "turn.terminal")),
        ];

        // Verify native child thread preserved BOTH itemIdentityVersion: 2 and pre-recorded child title.
        const childThreadEvent = t1Events.find(
          (
            e,
          ): e is Extract<
            ProviderAdapter.ProviderAdapterV2Event,
            { type: "provider_thread.updated" }
          > =>
            e.type === "provider_thread.updated" &&
            e.providerThread.nativeThreadRef?.nativeId === "child-session-1",
        );
        assert.isDefined(childThreadEvent);
        assert.equal(childThreadEvent?.providerThread.nativeMetadata?.itemIdentityVersion, 2);
        assert.equal(childThreadEvent?.providerThread.nativeMetadata?.title, "Pre-recorded Child");

        // Verify NO sessionScoped event reordered ahead of turn.terminal, and finalizeTurn included both usage + title + itemIdentityVersion + digest.
        const sessionScopedBeforeTerminal = t1Events.filter(
          (e) => e.type === "provider_thread.updated" && e.sessionScoped === true,
        );
        assert.deepEqual(sessionScopedBeforeTerminal, []);

        const rootUpdates = t1Events.filter(
          (
            e,
          ): e is Extract<
            ProviderAdapter.ProviderAdapterV2Event,
            { type: "provider_thread.updated" }
          > =>
            e.type === "provider_thread.updated" &&
            e.providerThread.nativeThreadRef?.nativeId === sid,
        );
        const finalRoot = rootUpdates.at(-1)!.providerThread;
        assert.equal(finalRoot.contextUsage?.usedTokens, 7777);
        assert.equal(finalRoot.nativeMetadata?.itemIdentityVersion, 2);
        assert.equal(finalRoot.nativeMetadata?.title, "Root Title");
        assert.isDefined(finalRoot.nativeMetadata?.acpPromptDelivery);

        // Late idle usage_update preserves itemIdentityVersion, title, AND acpPromptDelivery, and emits sessionScoped: true + status: "idle".
        yield* s1.latestController().sendUpdate({
          sessionId: sid,
          update: { sessionUpdate: "usage_update", used: 8888, size: 100000 },
        });
        const lateEvents = yield* s1.until((e) => e.type === "provider_thread.updated");
        const lateUpdate = lateEvents.at(-1) as Extract<
          ProviderAdapter.ProviderAdapterV2Event,
          { type: "provider_thread.updated" }
        >;
        assert.equal(lateUpdate.sessionScoped, true);
        assert.equal(lateUpdate.providerThread.status, "idle");
        assert.equal(lateUpdate.providerThread.contextUsage?.usedTokens, 8888);
        assert.equal(lateUpdate.providerThread.nativeMetadata?.itemIdentityVersion, 2);
        assert.equal(lateUpdate.providerThread.nativeMetadata?.title, "Root Title");
        assert.deepEqual(
          lateUpdate.providerThread.nativeMetadata?.acpPromptDelivery,
          finalRoot.nativeMetadata?.acpPromptDelivery,
        );

        // Turn 2: usage_update arriving during startTurnUnlocked (deferred via startingTurnSessionId) is merged into activeProviderThread without overwriting status to "idle".
        const startReached = yield* Deferred.make<void>();
        const startRelease = yield* Deferred.make<void>();
        verifyCursorGate = { reached: startReached, release: startRelease };

        const t2Fiber = yield* s1.session
          .startTurn(harness.makeTurn(lateUpdate.providerThread, "t2 start defer"))
          .pipe(Effect.forkChild);
        yield* Deferred.await(startReached);
        yield* s1.latestController().sendUpdate({
          sessionId: sid,
          update: { sessionUpdate: "usage_update", used: 4242, size: 100000 },
        });
        // No premature idle provider_thread.updated should have been emitted while startingTurnSessionId === sid.
        assert.deepEqual(
          (yield* s1.drainEvents()).filter((e) => e.type === "provider_thread.updated"),
          [],
        );
        yield* Deferred.succeed(startRelease, undefined);
        yield* Fiber.join(t2Fiber);
        const t2Events = yield* s1.until((e) => e.type === "turn.terminal");
        const t2RootUpdates = t2Events.filter(
          (
            e,
          ): e is Extract<
            ProviderAdapter.ProviderAdapterV2Event,
            { type: "provider_thread.updated" }
          > =>
            e.type === "provider_thread.updated" &&
            e.providerThread.nativeThreadRef?.nativeId === sid,
        );
        assert.equal(t2RootUpdates[0]?.providerThread.status, "active");
        assert.equal(t2RootUpdates[0]?.providerThread.contextUsage?.usedTokens, 4242);

        // If startTurnUnlocked is interrupted after a deferred usage_update, Effect.ensuring flushes publishProviderThreadState.
        const failReached = yield* Deferred.make<void>();
        const failRelease = yield* Deferred.make<void>();
        verifyCursorGate = { reached: failReached, release: failRelease };
        const tFailFiber = yield* s1.session
          .startTurn(harness.makeTurn(t2RootUpdates.at(-1)!.providerThread, "t3 interrupt"))
          .pipe(Effect.forkChild);
        yield* Deferred.await(failReached);
        yield* s1.latestController().sendUpdate({
          sessionId: sid,
          update: { sessionUpdate: "usage_update", used: 5353, size: 100000 },
        });
        assert.deepEqual(
          (yield* s1.drainEvents()).filter((e) => e.type === "provider_thread.updated"),
          [],
        );
        yield* Fiber.interrupt(tFailFiber);
        const flushedEvents = yield* s1.until((e) => e.type === "provider_thread.updated");
        const flushed = flushedEvents.at(-1) as Extract<
          ProviderAdapter.ProviderAdapterV2Event,
          { type: "provider_thread.updated" }
        >;
        assert.equal(flushed.providerThread.contextUsage?.usedTokens, 5353);
        assert.equal(flushed.sessionScoped, true);

        // Broken turn (INVALID_THINKING_SIGNATURE -> status: "error"): late usage_update preserves status: "error" (never overwrites to "idle") and omits acpPromptDelivery.
        nextTurnBroken = true;
        yield* s1.session.startTurn(harness.makeTurn(flushed.providerThread, "t4 broken"));
        const brokenEvents = yield* s1.until((e) => e.type === "turn.terminal");
        const brokenThread = lastUpdatedThread(brokenEvents);
        assert.equal(brokenThread.status, "error");
        assert.isUndefined(brokenThread.nativeMetadata?.acpPromptDelivery);

        yield* s1.latestController().sendUpdate({
          sessionId: sid,
          update: { sessionUpdate: "usage_update", used: 9999, size: 100000 },
        });
        const lateBrokenEvents = yield* s1.until((e) => e.type === "provider_thread.updated");
        const lateBroken = lateBrokenEvents.at(-1) as Extract<
          ProviderAdapter.ProviderAdapterV2Event,
          { type: "provider_thread.updated" }
        >;
        assert.equal(lateBroken.providerThread.status, "error");
        assert.equal(lateBroken.providerThread.contextUsage?.usedTokens, 9999);
        assert.isUndefined(lateBroken.providerThread.nativeMetadata?.acpPromptDelivery);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "post-settle flavor.steering and interrupted steerWithPrompt do not hang deferred finalize",
    () =>
      Effect.gen(function* () {
        // 1. Opted-in flavor.steering post-settle steer settles cleanly without hanging deferred finalize.
        const steerScheduled = yield* Deferred.make<void>();
        let steerPendingOnce = true;
        const hSteer = yield* makeHarness({
          optedIn: true,
          testHooks: {
            onDeferredFinalizeScheduled: () =>
              Deferred.succeed(steerScheduled, undefined).pipe(Effect.asVoid),
          },
          wrapFlavor: (flavor) => ({
            ...flavor,
            deferFinalizeForBackgroundWork: true,
            steersWithPrompt: () => false,
            steering: { send: () => Effect.undefined },
            hasPendingReply: () =>
              Effect.sync(() => {
                if (!steerPendingOnce) return false;
                steerPendingOnce = false;
                return true;
              }),
          }),
        });
        const sSteer = yield* hSteer.openSession("post-settle-steering");
        const tSteer0 = yield* sSteer.session.ensureThread({
          threadId: ThreadId.make("thread-post-settle-steering"),
          modelSelection: DEFAULT_MODEL_SELECTION,
          runtimePolicy: DEFAULT_RUNTIME_POLICY,
        });
        yield* sSteer.session.startTurn(hSteer.makeTurn(tSteer0, "turn 1"));
        const steerTurnStart = yield* sSteer.until((e) => e.type === "provider_turn.updated");
        const steerTurnId = (
          steerTurnStart.at(-1) as Extract<
            ProviderAdapter.ProviderAdapterV2Event,
            { type: "provider_turn.updated" }
          >
        ).providerTurn.id;
        yield* Deferred.await(steerScheduled);
        yield* sSteer.session.steerTurn!({
          threadId: tSteer0.appThreadId!,
          runId: RunId.make("run-post-settle-steering"),
          providerThread: tSteer0,
          providerTurnId: steerTurnId,
          message: {
            messageId: MessageId.make("msg-post-settle-steering"),
            text: "follow up",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        });
        for (let i = 0; i < 6; i++) {
          yield* TestClock.adjust("1 minute");
          yield* Effect.yieldNow;
        }
        const steerEndEvents = yield* sSteer.drainEvents();
        assert.isTrue(steerEndEvents.some((e) => e.type === "turn.terminal"));
        assert.isUndefined(lastUpdatedThread(steerEndEvents).nativeMetadata?.acpPromptDelivery);

        // 2. Interrupted post-settle steerWithPrompt settles cleanly without hanging deferred finalize.
        const intScheduled = yield* Deferred.make<void>();
        const watchEntered = yield* Deferred.make<void>();
        const watchGate = yield* Deferred.make<void>();
        let intPendingOnce = true;
        let watchCalls = 0;
        const hInt = yield* makeHarness({
          optedIn: true,
          testHooks: {
            onDeferredFinalizeScheduled: () =>
              Deferred.succeed(intScheduled, undefined).pipe(Effect.asVoid),
          },
          wrapFlavor: (flavor) => ({
            ...flavor,
            deferFinalizeForBackgroundWork: true,
            steersWithPrompt: () => true,
            watchPromptOutcome: () =>
              Effect.gen(function* () {
                watchCalls += 1;
                if (watchCalls === 2) {
                  yield* Deferred.succeed(watchEntered, undefined);
                  yield* Deferred.await(watchGate);
                }
                return () => Effect.undefined;
              }),
            hasPendingReply: () =>
              Effect.sync(() => {
                if (!intPendingOnce) return false;
                intPendingOnce = false;
                return true;
              }),
          }),
        });
        const sInt = yield* hInt.openSession("post-settle-int-steer");
        const tInt0 = yield* sInt.session.ensureThread({
          threadId: ThreadId.make("thread-post-settle-int-steer"),
          modelSelection: DEFAULT_MODEL_SELECTION,
          runtimePolicy: DEFAULT_RUNTIME_POLICY,
        });
        yield* sInt.session.startTurn(hInt.makeTurn(tInt0, "turn 1"));
        const intTurnStart = yield* sInt.until((e) => e.type === "provider_turn.updated");
        const intTurnId = (
          intTurnStart.at(-1) as Extract<
            ProviderAdapter.ProviderAdapterV2Event,
            { type: "provider_turn.updated" }
          >
        ).providerTurn.id;
        yield* Deferred.await(intScheduled);
        const steerFiber = yield* sInt.session.steerTurn!({
          threadId: tInt0.appThreadId!,
          runId: RunId.make("run-post-settle-int-steer"),
          providerThread: tInt0,
          providerTurnId: intTurnId,
          message: {
            messageId: MessageId.make("msg-post-settle-int-steer"),
            text: "interrupted steer",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        }).pipe(Effect.forkChild);
        yield* Deferred.await(watchEntered);
        yield* Fiber.interrupt(steerFiber);
        for (let i = 0; i < 6; i++) {
          yield* TestClock.adjust("1 minute");
          yield* Effect.yieldNow;
        }
        const intEndEvents = yield* sInt.drainEvents();
        assert.isTrue(intEndEvents.some((e) => e.type === "turn.terminal"));
        assert.isUndefined(lastUpdatedThread(intEndEvents).nativeMetadata?.acpPromptDelivery);
      }).pipe(Effect.provide(layerSession)),
  );
});
