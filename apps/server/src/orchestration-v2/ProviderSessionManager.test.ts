import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  type ModelSelection,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderSessionId,
  ThreadId,
  missingWorkspaceMessage,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as McpProviderSession from "@t3tools/provider-core/server/mcpSession";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import { HttpServer } from "effect/http";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PortScanner from "../preview/PortScanner.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import { ProviderWorkspaceMissingError } from "../provider/Errors.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import {
  CodexProviderCapabilitiesV2,
  normalizeCodexThreadLoadModelSelection,
} from "./Adapters/CodexAdapterV2.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import { layerRealGit } from "./ProviderTurnStartService.testkit.ts";
import * as RuntimeLayer from "./runtimeLayer.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

const layerTestDatabase = SqlitePersistence.layerMemory;
const layerTestStores = Layer.merge(EventStore.layer, ProjectionStore.layer).pipe(
  Layer.provide(layerTestDatabase),
);
const layerTestEventSink = EventSink.layer.pipe(
  Layer.provide(Layer.mergeAll(layerTestStores, layerTestDatabase)),
);

interface ToolCallSweepGate {
  readonly arrivals: Queue.Queue<ThreadId>;
  readonly gate: Deferred.Deferred<void>;
}

// Holds every released-tool-call sweep at its first read so a test can count concurrent sweeps.
const layerGatedToolCallSweepProjectionStore = (sweeps: ToolCallSweepGate) =>
  Layer.effect(
    ProjectionStore.ProjectionStoreV2,
    Effect.gen(function* () {
      const delegate = yield* ProjectionStore.ProjectionStoreV2;
      return ProjectionStore.ProjectionStoreV2.of({
        ...delegate,
        getThreadRecords: (threadId, fields, filter) =>
          filter?.turnItemTypes?.includes("dynamic_tool") === true &&
          !filter.turnItemTypes.includes("subagent")
            ? Queue.offer(sweeps.arrivals, threadId).pipe(
                Effect.andThen(Deferred.await(sweeps.gate)),
                Effect.andThen(delegate.getThreadRecords(threadId, fields, filter)),
              )
            : delegate.getThreadRecords(threadId, fields, filter),
      });
    }),
  ).pipe(Layer.provide(layerTestStores));

const CodexCapabilities: OrchestrationV2ProviderCapabilities = CodexProviderCapabilitiesV2;
const ExclusiveCapabilities: OrchestrationV2ProviderCapabilities = {
  ...CodexCapabilities,
  sessions: { ...CodexCapabilities.sessions, supportsMultipleProviderThreadsPerSession: false },
};

interface TestProviderRuntimeState {
  readonly openCount: number;
  readonly closeCount: number;
  readonly interruptCount: number;
  readonly resumeCount: number;
  readonly unloadedNativeThreadIds: ReadonlyArray<string>;
  readonly eventQueues: ReadonlyMap<
    string,
    Queue.Queue<ProviderAdapter.ProviderAdapterV2Event, Cause.Done>
  >;
}

const emptyState: TestProviderRuntimeState = {
  openCount: 0,
  closeCount: 0,
  interruptCount: 0,
  resumeCount: 0,
  unloadedNativeThreadIds: [],
  eventQueues: new Map(),
};

const tid = ThreadId.make;
const makeGate = Deferred.make<void>();
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const runtimePolicy = {
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: process.cwd(),
} satisfies ProviderAdapter.ProviderAdapterV2RuntimePolicy;

const layerTestMcpRegistry = Layer.effect(
  McpSessionRegistry.McpSessionRegistry,
  McpSessionRegistry.__testing.make(),
).pipe(
  Layer.provide(
    Layer.succeed(
      HttpServer.HttpServer,
      HttpServer.HttpServer.of({
        address: NetAddress.inetAddressFromIpStringUnsafe("127.0.0.1", 43123),
        serve: (() => Effect.void) as HttpServer.HttpServer["Service"]["serve"],
      }),
    ),
  ),
  Layer.provide(
    Layer.succeed(
      ServerEnvironment.ServerEnvironment,
      ServerEnvironment.ServerEnvironment.of({
        getEnvironmentId: Effect.succeed(
          EnvironmentId.make("environment-provider-session-manager"),
        ),
        getDescriptor: Effect.die("unused"),
      }),
    ),
  ),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const extractBearerToken = (config: McpProviderSession.McpProviderSessionConfig | undefined) =>
  config?.authorizationHeader.replace(/^Bearer\s+/, "");

const eventQueueFor = Effect.fn("test.eventQueueFor")(function* (
  state: Ref.Ref<TestProviderRuntimeState>,
  providerSessionId: ProviderSessionId,
) {
  const queue = (yield* Ref.get(state)).eventQueues.get(String(providerSessionId));
  assert.isDefined(queue);
  return queue!;
});

const makeProviderSession = (
  providerSessionId: ProviderSessionId,
  now: DateTime.Utc,
  capabilities = CodexCapabilities,
): OrchestrationV2ProviderSession => ({
  id: providerSessionId,
  driver: CODEX_DRIVER,
  providerInstanceId: modelSelection.instanceId,
  status: "ready",
  cwd: process.cwd(),
  model: "gpt-5.4",
  capabilities,
  createdAt: now,
  updatedAt: now,
  lastError: null,
});

const turnTerminalEvent = (
  idAllocator: IdAllocator.IdAllocatorV2["Service"],
  providerThreadId: OrchestrationV2ProviderThread["id"],
  nativeTurnId: string,
  runOrdinal = 1,
): ProviderAdapter.ProviderAdapterV2Event => ({
  type: "turn.terminal",
  driver: CODEX_DRIVER,
  providerThreadId,
  providerTurnId: idAllocator.derive.providerTurn({ driver: CODEX_DRIVER, nativeTurnId }),
  runOrdinal,
  status: "completed",
  failure: null,
  threadDisposition: "reusable",
});

const sessionUpdatedEvent = (
  runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime,
  patch: Partial<OrchestrationV2ProviderSession> = {},
): ProviderAdapter.ProviderAdapterV2Event => ({
  type: "provider_session.updated",
  driver: CODEX_DRIVER,
  providerSession: { ...runtime.providerSession, ...patch },
});

const makeProviderThread = (
  idAllocator: IdAllocator.IdAllocatorV2["Service"],
  threadId: ThreadId,
  providerSessionId: ProviderSessionId,
  now: DateTime.Utc,
  nativeThreadId = "native-thread",
): OrchestrationV2ProviderThread => ({
  id: idAllocator.derive.providerThread({ driver: CODEX_DRIVER, nativeThreadId }),
  driver: CODEX_DRIVER,
  providerInstanceId: modelSelection.instanceId,
  providerSessionId,
  appThreadId: threadId,
  ownerNodeId: null,
  nativeThreadRef: { driver: CODEX_DRIVER, nativeId: nativeThreadId, strength: "strong" },
  nativeConversationHeadRef: null,
  status: "idle",
  firstRunOrdinal: null,
  lastRunOrdinal: null,
  handoffIds: [],
  forkedFrom: null,
  createdAt: now,
  updatedAt: now,
});

const seedThread = Effect.fn("test.seedThread")(function* (
  threadId: ThreadId,
  options: { readonly projectId?: ProjectId } = {},
) {
  const eventSink = yield* EventSink.EventSinkV2;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const now = yield* DateTime.now;
  const projectId =
    options.projectId ??
    (yield* idAllocator.allocate.project({ fixtureName: "provider-session-manager" }));
  const thread: OrchestrationV2AppThread = {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId,
    title: "Provider session manager",
    providerInstanceId: modelSelection.instanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: idAllocator.derive.providerThread({
      driver: CODEX_DRIVER,
      nativeThreadId: "native-thread",
    }),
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
  yield* eventSink.write({
    events: [
      {
        id: yield* idAllocator.allocate.event({ threadId }),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: thread,
      },
    ],
  });
  const providerSessionId = yield* idAllocator.allocate.providerSession({
    providerInstanceId: modelSelection.instanceId,
    threadId,
  });
  return { threadId, providerSessionId, now };
});

const openSession = Effect.fn("test.openSession")(function* (
  threadId: ThreadId,
  providerSessionId: ProviderSessionId,
  policy: ProviderAdapter.ProviderAdapterV2RuntimePolicy = runtimePolicy,
) {
  return yield* (yield* ProviderSessionManager.ProviderSessionManagerV2).open({
    threadId,
    providerSessionId,
    modelSelection,
    runtimePolicy: policy,
  });
});

const openSeededSession = Effect.fn("test.openSeededSession")(function* (
  threadId: ThreadId,
  options: { readonly providerSessionId?: ProviderSessionId } = {},
) {
  const seeded = yield* seedThread(threadId);
  const providerSessionId = options.providerSessionId ?? seeded.providerSessionId;
  const runtime = yield* openSession(threadId, providerSessionId);
  return { threadId, providerSessionId, runtime, now: seeded.now };
});

const startTestTurn = Effect.fn("test.startTestTurn")(function* (input: {
  readonly runtime: ProviderAdapter.ProviderAdapterV2SessionRuntime;
  readonly threadId: ThreadId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly ordinal?: number;
  readonly selection?: ModelSelection;
}) {
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
  const ordinal = input.ordinal ?? 1;
  const runId = idAllocator.derive.run({ threadId: input.threadId, ordinal });
  return yield* input.runtime.startTurn({
    appThread: (yield* projectionStore.getThreadProjection(input.threadId)).thread,
    threadId: input.threadId,
    runId,
    runOrdinal: ordinal,
    providerTurnOrdinal: ordinal,
    attemptId: idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 }),
    rootNodeId: idAllocator.derive.rootNode({ runId }),
    providerThread: input.providerThread,
    message: {
      createdBy: "user",
      creationSource: "web",
      messageId: yield* idAllocator.allocate.message({ threadId: input.threadId, ordinal }),
      text: "turn",
      attachments: [],
    },
    modelSelection: input.selection ?? modelSelection,
    runtimePolicy,
  });
});

const unimplemented = (detail: string) =>
  Effect.fail(new ProviderAdapter.ProviderAdapterProtocolError({ driver: CODEX_DRIVER, detail }));

interface TestAdapterOptions {
  readonly normalizeThreadLoadModelSelection?: (selection: ModelSelection) => ModelSelection;
  readonly capabilities?: OrchestrationV2ProviderCapabilities;
  readonly mcpConfigs?: Ref.Ref<
    ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
  >;
  readonly beforeOpen?: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly initialProviderItemIdentityVersion?: 2;
  }) => Effect.Effect<void>;
  readonly backgroundTasksEndWithProcess?: boolean;
  readonly canResumeAfterRestart?: boolean;
  readonly runtimeIdleTimeoutMs?: number;
  readonly unloads?: Queue.Queue<string>;
  readonly spawnBeforeOpen?: boolean;
  readonly eventStreamsEnded?: Queue.Queue<ProviderSessionId>;
}

const makeProviderAdapter = Effect.fnUntraced(function* (
  state: Ref.Ref<TestProviderRuntimeState>,
  options: TestAdapterOptions = {},
) {
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const countClose = Effect.addFinalizer(() =>
    Ref.update(state, (s) => ({ ...s, closeCount: s.closeCount + 1 })).pipe(
      Effect.andThen(options.unloads ? Queue.offer(options.unloads, "close") : Effect.void),
    ),
  );
  const recordMcpConfig = Effect.fnUntraced(function* (threadId: ThreadId) {
    if (!options.mcpConfigs) return;
    const mcpConfig = yield* mcpSessions.read(threadId);
    yield* Ref.update(options.mcpConfigs, (configs) => [...configs, mcpConfig]);
  });

  return ProviderAdapter.ProviderAdapterV2.of({
    instanceId: modelSelection.instanceId,
    driver: CODEX_DRIVER,
    getCapabilities: () => Effect.succeed(options.capabilities ?? CodexCapabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (input) =>
      Effect.gen(function* () {
        if (options.spawnBeforeOpen) {
          yield* countClose;
          yield* recordMcpConfig(input.threadId);
        }
        if (options.beforeOpen) yield* options.beforeOpen(input);
        if (!options.spawnBeforeOpen) yield* recordMcpConfig(input.threadId);

        const now = yield* DateTime.now;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event, Cause.Done>();
        let session = makeProviderSession(input.providerSessionId, now, options.capabilities);
        yield* Ref.update(state, (s) => {
          const eventQueues = new Map(s.eventQueues);
          eventQueues.set(String(input.providerSessionId), events);
          return { ...s, openCount: s.openCount + 1, eventQueues };
        });
        if (!options.spawnBeforeOpen) yield* countClose;

        return {
          instanceId: modelSelection.instanceId,
          driver: CODEX_DRIVER,
          providerSessionId: input.providerSessionId,
          ...(options.normalizeThreadLoadModelSelection
            ? { normalizeThreadLoadModelSelection: options.normalizeThreadLoadModelSelection }
            : {}),
          get providerSession() {
            return session;
          },
          events: Stream.fromQueue(events).pipe(
            Stream.tap((event) =>
              Effect.sync(() => {
                if (event.type === "provider_session.updated") session = event.providerSession;
              }),
            ),
            Stream.ensuring(
              options.eventStreamsEnded
                ? Queue.offer(options.eventStreamsEnded, input.providerSessionId)
                : Effect.void,
            ),
          ),
          ...(options.backgroundTasksEndWithProcess === false
            ? {}
            : { backgroundTasksEndWithProcess: true as const }),
          ...(options.canResumeAfterRestart !== undefined
            ? { canResumeAfterRestart: options.canResumeAfterRestart }
            : {}),
          ...(options.runtimeIdleTimeoutMs !== undefined
            ? { idleTimeoutMs: options.runtimeIdleTimeoutMs }
            : {}),
          ensureThread: () => unimplemented("ensureThread unused in test"),
          resumeThread: (threadInput) =>
            Ref.update(state, (s) => ({ ...s, resumeCount: s.resumeCount + 1 })).pipe(
              Effect.as(threadInput.providerThread),
            ),
          startTurn: () => Effect.void,
          resumeTurn: () => Effect.void,
          compactThread: () => Effect.void,
          steerTurn: () => Effect.void,
          interruptTurn: () =>
            Ref.update(state, (s) => ({ ...s, interruptCount: s.interruptCount + 1 })),
          unloadThread: ({ providerThread, archive }) =>
            Ref.update(state, (s) => ({
              ...s,
              unloadedNativeThreadIds: [
                ...s.unloadedNativeThreadIds,
                providerThread.nativeThreadRef?.nativeId ?? "",
              ],
            })).pipe(
              Effect.andThen(
                options.unloads
                  ? Queue.offer(
                      options.unloads,
                      `${archive ? "archive" : "unload"}:${providerThread.nativeThreadRef?.nativeId}`,
                    )
                  : Effect.void,
              ),
            ),
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () => unimplemented("readThreadSnapshot unused in test"),
          rollbackThread: () => unimplemented("rollbackThread unused in test"),
          forkThread: () => unimplemented("forkThread unused in test"),
        } satisfies ProviderAdapter.ProviderAdapterV2SessionRuntime;
      }),
  });
});

interface TestLayerInput extends TestAdapterOptions {
  readonly state: Ref.Ref<TestProviderRuntimeState>;
  readonly idleTimeoutMs?: number;
  readonly maxIdlePinMs?: number;
  readonly retired?: Deferred.Deferred<void>;
  readonly serverSettingsLayer?: ReturnType<typeof ServerSettings.layerTest>;
  readonly portDiscoveryLayer?: Layer.Layer<PortScanner.PortDiscovery>;
  readonly toolCallSweepGate?: ToolCallSweepGate;
}

const layerTestProjectService = RuntimeLayer.layerProjectService.pipe(
  Layer.provide(
    ProjectEnrichmentService.layer.pipe(
      Layer.provide(RepositoryIdentityResolver.layer),
      Layer.provide(ProjectFaviconResolver.layer.pipe(Layer.provide(T3ProjectFileLoader.layer))),
      Layer.provideMerge(WorkspacePaths.layer),
    ),
  ),
  Layer.provide(layerRealGit),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provideMerge(ProjectStore.layer),
  Layer.provide(layerTestDatabase),
);

const layerProviderEventIngestorTest = ProviderEventIngestor.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      ProviderInstanceRegistry.layerEmpty,
      layerTestEventSink,
      IdAllocator.layer,
      layerTestStores,
      ThreadCommandExecutor.layer,
    ).pipe(Layer.provideMerge(layerRealGit)),
  ),
);

function layerTest(input: TestLayerInput) {
  const layerRegistry = Layer.unwrap(
    makeProviderAdapter(input.state, input).pipe(
      Effect.map((adapter) =>
        ProviderAdapterRegistry.layerSingle(
          input.retired ? { ...adapter, retired: Deferred.await(input.retired) } : adapter,
        ),
      ),
    ),
  );
  return Layer.mergeAll(
    layerTestStores,
    layerTestEventSink,
    layerTestProjectService,
    EffectOutbox.layer.pipe(Layer.provide(layerTestDatabase)),
    IdAllocator.layer,
    layerTestMcpRegistry,
    McpProviderSessions.layer,
    ThreadCommandExecutor.layer,
    ProviderSessionManager.layerWithOptions({
      ...(input.idleTimeoutMs !== undefined ? { idleTimeoutMs: input.idleTimeoutMs } : {}),
      ...(input.maxIdlePinMs !== undefined ? { maxIdlePinMs: input.maxIdlePinMs } : {}),
    }).pipe(
      Layer.provide(
        Layer.mergeAll(
          layerRegistry.pipe(Layer.provideMerge(McpProviderSessions.layer)),
          CommandOutputHub.layer.pipe(
            Layer.provide(Layer.merge(layerTestEventSink, layerTestStores)),
          ),
          layerTestEventSink,
          IdAllocator.layer,
          layerProviderEventIngestorTest,
          layerTestMcpRegistry,
          layerTestStores,
          ProviderInstallationGate.layer,
          ThreadCommandExecutor.layer,
          ...(input.serverSettingsLayer ? [input.serverSettingsLayer] : []),
          layerTestProjectService,
          ...(input.portDiscoveryLayer ? [input.portDiscoveryLayer] : []),
          ...(input.toolCallSweepGate
            ? [layerGatedToolCallSweepProjectionStore(input.toolCallSweepGate)]
            : []),
        ),
      ),
    ),
  ).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
}

interface SessionManagerContext {
  readonly state: Ref.Ref<TestProviderRuntimeState>;
  readonly getState: Effect.Effect<TestProviderRuntimeState>;
  readonly manager: ProviderSessionManager.ProviderSessionManagerV2["Service"];
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
}

const withSessionManager = <A, E, R>(
  options: Omit<TestLayerInput, "state">,
  body: (ctx: SessionManagerContext) => Effect.Effect<A, E, R>,
) =>
  Ref.make(emptyState).pipe(
    Effect.flatMap((state) =>
      Effect.gen(function* () {
        return yield* body({
          state,
          getState: Ref.get(state),
          manager: yield* ProviderSessionManager.ProviderSessionManagerV2,
          idAllocator: yield* IdAllocator.IdAllocatorV2,
        });
      }).pipe(Effect.provide(layerTest({ ...options, state }))),
    ),
  );

const MCP_ACCESS_PROJECT_ID = ProjectId.make("project-provider-session-manager-browser-access");

const runMcpAccessScenario = Effect.fn("test.runMcpAccessScenario")(function* (
  settings: Parameters<typeof ServerSettings.layerTest>[0],
  projectExists = true,
) {
  const mcpConfigs = yield* Ref.make<
    ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
  >([]);
  const threadId = tid("thread-provider-session-manager-browser-access");
  const at = "2026-01-01T00:00:00.000Z";

  return yield* withSessionManager(
    { idleTimeoutMs: 1_000, mcpConfigs, serverSettingsLayer: ServerSettings.layerTest(settings) },
    Effect.fn("test.runMcpAccessScenario.body")(function* ({ manager }) {
      const registry = yield* McpSessionRegistry.McpSessionRegistry;
      if (projectExists) {
        yield* (yield* ProjectStore.ProjectStoreV2).apply({
          aggregateKind: "project",
          aggregateId: MCP_ACCESS_PROJECT_ID,
          sequence: 1,
          occurredAt: at,
          eventId: EventId.make(`project:${MCP_ACCESS_PROJECT_ID}`),
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "project.created",
          payload: {
            projectId: MCP_ACCESS_PROJECT_ID,
            title: "Browser access project",
            workspaceRoot: process.cwd(),
            defaultModelSelection: null,
            scripts: [],
            createdAt: at,
            updatedAt: at,
          },
        });
      }
      const { providerSessionId } = yield* seedThread(threadId, {
        projectId: MCP_ACCESS_PROJECT_ID,
      });
      yield* openSession(threadId, providerSessionId).pipe(Effect.ignore);
      const captured = (yield* Ref.get(mcpConfigs))[0];
      const token = extractBearerToken(captured);
      const resolved = token ? yield* registry.resolve(token) : undefined;
      yield* manager.close(providerSessionId).pipe(Effect.ignore);
      return { captured, resolved };
    }),
  );
});

it.effect("ProviderSessionManagerV2 opens independent sessions concurrently", () =>
  Effect.gen(function* () {
    const openStartedCount = yield* Ref.make(0);
    const [firstOpenStarted, secondOpenStarted, releaseOpens] = [
      yield* makeGate,
      yield* makeGate,
      yield* makeGate,
    ];

    yield* withSessionManager(
      {
        idleTimeoutMs: 60_000,
        beforeOpen: Effect.fn("test.beforeConcurrentOpen")(function* () {
          const count = yield* Ref.modify(openStartedCount, (n) => [n + 1, n + 1]);
          yield* Deferred.succeed(count === 1 ? firstOpenStarted : secondOpenStarted, undefined);
          yield* Deferred.await(releaseOpens);
        }),
      },
      Effect.fn("test.concurrentOpens")(function* ({ getState }) {
        const [first, second] = [
          yield* seedThread(tid("thread-psm-concurrent-a")),
          yield* seedThread(tid("thread-psm-concurrent-b")),
        ];
        const firstFiber = yield* openSession(first.threadId, first.providerSessionId).pipe(
          Effect.forkScoped,
        );
        yield* Deferred.await(firstOpenStarted);
        const secondFiber = yield* openSession(second.threadId, second.providerSessionId).pipe(
          Effect.forkScoped,
        );

        yield* Deferred.await(secondOpenStarted);
        assert.equal(yield* Ref.get(openStartedCount), 2);
        yield* Deferred.succeed(releaseOpens, undefined);
        const [firstRuntime, secondRuntime] = yield* Effect.all([
          Fiber.join(firstFiber),
          Fiber.join(secondFiber),
        ]);
        assert.notStrictEqual(firstRuntime, secondRuntime);
        assert.equal((yield* getState).openCount, 2);
      }),
    );
  }),
);

it.effect("ProviderSessionManagerV2 closes every live session for a provider instance", () =>
  Effect.gen(function* () {
    const eventStreamsEnded = yield* Queue.unbounded<ProviderSessionId>();
    yield* withSessionManager(
      { idleTimeoutMs: 60_000, eventStreamsEnded },
      Effect.fn("test.closeInstance")(function* ({ manager, getState }) {
        const [first, second] = [
          yield* openSeededSession(tid("thread-psm-logout-a")),
          yield* openSeededSession(tid("thread-psm-logout-b")),
        ];
        yield* manager.closeInstance(modelSelection.instanceId);

        assert.isTrue(Option.isNone(yield* manager.get(first.providerSessionId)));
        assert.isTrue(Option.isNone(yield* manager.get(second.providerSessionId)));
        assert.equal((yield* getState).closeCount, 2);
        // Like Codex and Claude, the fake adapter never ends its event queue; release must still stop the pump.
        assert.sameMembers(
          [yield* Queue.take(eventStreamsEnded), yield* Queue.take(eventStreamsEnded)],
          [first.providerSessionId, second.providerSessionId],
        );
      }),
    );
  }),
);

it.effect("ProviderSessionManagerV2 releases sessions when their provider instance retires", () =>
  Effect.gen(function* () {
    const eventStreamsEnded = yield* Queue.unbounded<ProviderSessionId>();
    const retired = yield* makeGate;
    yield* withSessionManager(
      { idleTimeoutMs: 60_000, eventStreamsEnded, retired },
      Effect.fn("test.retired")(function* ({ manager, getState }) {
        const { providerSessionId } = yield* openSeededSession(tid("thread-psm-retired"));
        assert.isTrue(yield* manager.isLive(providerSessionId));

        yield* Deferred.succeed(retired, undefined);

        assert.equal(yield* Queue.take(eventStreamsEnded), providerSessionId);
        assert.isFalse(yield* manager.isLive(providerSessionId));
        assert.equal((yield* getState).closeCount, 1);
      }),
    );
  }),
);

it.effect("ProviderSessionManagerV2 opens a duplicate session only once", () =>
  Effect.gen(function* () {
    const openStartedCount = yield* Ref.make(0);
    const [firstOpenStarted, releaseOpen] = [yield* makeGate, yield* makeGate];

    yield* withSessionManager(
      {
        idleTimeoutMs: 60_000,
        beforeOpen: () =>
          Ref.updateAndGet(openStartedCount, (n) => n + 1).pipe(
            Effect.tap(() => Deferred.succeed(firstOpenStarted, undefined)),
            Effect.andThen(Deferred.await(releaseOpen)),
          ),
      },
      Effect.fn("test.singleFlight")(function* ({ getState }) {
        const seeded = yield* seedThread(tid("thread-psm-single-flight"));
        const open = openSession(seeded.threadId, seeded.providerSessionId);
        const firstFiber = yield* open.pipe(Effect.forkScoped);
        yield* Deferred.await(firstOpenStarted);
        const secondFiber = yield* open.pipe(Effect.forkScoped);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        assert.equal(yield* Ref.get(openStartedCount), 1);

        yield* Deferred.succeed(releaseOpen, undefined);
        const [firstRuntime, secondRuntime] = yield* Effect.all([
          Fiber.join(firstFiber),
          Fiber.join(secondFiber),
        ]);
        assert.strictEqual(firstRuntime, secondRuntime);
        assert.equal((yield* getState).openCount, 1);
      }),
    );
  }),
);

it.effect("ProviderSessionManagerV2 cleans up an open interrupted mid-handshake", () =>
  Effect.gen(function* () {
    const mcpConfigs = yield* Ref.make<
      ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
    >([]);
    const handshakeStarted = yield* makeGate;
    const holdHandshake = yield* Ref.make(true);

    yield* withSessionManager(
      {
        idleTimeoutMs: 60_000,
        mcpConfigs,
        spawnBeforeOpen: true,
        beforeOpen: () =>
          Ref.get(holdHandshake).pipe(
            Effect.flatMap((hold) =>
              hold
                ? Deferred.succeed(handshakeStarted, undefined).pipe(Effect.andThen(Effect.never))
                : Effect.void,
            ),
          ),
      },
      Effect.fn("test.interruptedOpen")(function* ({ manager, getState }) {
        const registry = yield* McpSessionRegistry.McpSessionRegistry;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const { threadId, providerSessionId } = yield* seedThread(
          tid("thread-psm-interrupted-open"),
        );

        const opening = yield* openSession(threadId, providerSessionId).pipe(Effect.forkScoped);
        yield* Deferred.await(handshakeStarted);
        const token = extractBearerToken((yield* Ref.get(mcpConfigs)).at(-1));
        assert.isDefined(token);
        assert.isDefined(yield* registry.resolve(token!));

        yield* Fiber.interrupt(opening);

        assert.equal((yield* getState).closeCount, 1);
        assert.isUndefined(yield* registry.resolve(token!));
        assert.isUndefined(yield* mcpSessions.read(threadId));
        assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));

        yield* Ref.set(holdHandshake, false);
        yield* openSession(threadId, providerSessionId);
        const replacementToken = extractBearerToken((yield* Ref.get(mcpConfigs)).at(-1));
        assert.isDefined(replacementToken);
        assert.notEqual(replacementToken, token);
        assert.equal(
          (yield* projectionStore.getThreadProjection(threadId)).providerSessions.at(-1)?.status,
          "ready",
        );

        yield* manager.close(providerSessionId);
        assert.isUndefined(yield* registry.resolve(replacementToken!));
      }),
    );
  }),
);

// regression: #15571 an interrupted session start did not clean up
it.effect(
  "ProviderSessionManagerV2 keeps a shared session a sibling is busy on when releasing",
  () =>
    withSessionManager(
      { idleTimeoutMs: 60 * 60_000 },
      Effect.fn("test.releaseUnlessBusy")(function* ({ manager, idAllocator }) {
        const [stopping, sibling] = [
          tid("thread-psm-release-stopping"),
          tid("thread-psm-release-sibling"),
        ];
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });
        const { runtime, now } = yield* openSeededSession(stopping, { providerSessionId });
        yield* openSeededSession(sibling, { providerSessionId });
        const providerThreadOf = (threadId: ThreadId) =>
          makeProviderThread(idAllocator, threadId, providerSessionId, now, `native-${threadId}`);
        yield* startTestTurn({
          runtime,
          threadId: sibling,
          providerThread: providerThreadOf(sibling),
        });
        const release = (own: ThreadId) =>
          manager.releaseUnlessBusy({
            providerSessionId,
            ownProviderThreadIds: [providerThreadOf(own).id],
            throughRunOrdinal: 1,
            reason: "manual_shutdown",
          });

        assert.isFalse(yield* release(stopping));
        assert.isTrue(yield* manager.isLive(providerSessionId));
        assert.isTrue(yield* release(sibling));
        assert.isFalse(yield* manager.isLive(providerSessionId));

        // A turn that starts on a runtime released meanwhile fails instead of running on it.
        const startOnReleased = Effect.flip(
          startTestTurn({
            runtime,
            threadId: stopping,
            providerThread: providerThreadOf(stopping),
          }),
        );
        assert.equal((yield* startOnReleased)._tag, "ProviderAdapterTurnStartError");

        // Nor may it leave its turn busy on a replacement opened under the same id.
        yield* openSession(sibling, providerSessionId);
        assert.equal((yield* startOnReleased)._tag, "ProviderAdapterTurnStartError");
        assert.isTrue(yield* release(sibling));
      }),
    ),
);

it.effect.each([
  { resume: "native resume", supportsNativeResume: true, minutes: 2 },
  { resume: "no native resume", supportsNativeResume: false, minutes: 30 },
  {
    resume: "turn resume but no restart resume",
    supportsNativeResume: true,
    canResumeAfterRestart: false,
    minutes: 30,
  },
  {
    resume: "restart resume and its own idle timeout",
    supportsNativeResume: true,
    canResumeAfterRestart: true,
    runtimeIdleTimeoutMs: 30 * 60_000,
    minutes: 30,
  },
])(
  "ProviderSessionManagerV2 releases an idle session with $resume after $minutes minutes",
  ({ supportsNativeResume, canResumeAfterRestart, runtimeIdleTimeoutMs, minutes }) =>
    withSessionManager(
      {
        capabilities: {
          ...CodexCapabilities,
          turns: { ...CodexCapabilities.turns, supportsNativeResume },
        },
        ...(canResumeAfterRestart !== undefined ? { canResumeAfterRestart } : {}),
        ...(runtimeIdleTimeoutMs !== undefined ? { runtimeIdleTimeoutMs } : {}),
      },
      Effect.fn("test.idleTimeout")(function* ({ manager }) {
        const { providerSessionId } = yield* openSeededSession(tid("thread-default-idle-timeout"));
        yield* TestClock.adjust(minutes * 60_000 - 1_000);
        assert.isTrue(yield* manager.isLive(providerSessionId));
        yield* TestClock.adjust("1 second");
        assert.isFalse(yield* manager.isLive(providerSessionId));
      }),
    ),
);

it.effect.each(["completed", "interrupted"] as const)(
  "ProviderSessionManagerV2 keeps a session while its baseline waits, then releases it (%s)",
  (outcome) =>
    withSessionManager(
      { idleTimeoutMs: 1_000 },
      Effect.fn("test.holdForTurnStart")(function* ({ manager, idAllocator }) {
        const { threadId, providerSessionId, now } = yield* openSeededSession(
          tid("thread-turn-start-waits-on-baseline"),
        );
        const providerThread = makeProviderThread(
          idAllocator,
          threadId,
          providerSessionId,
          now,
          `native-${threadId}`,
        );
        const [baselineDone, baselineStarted] = [yield* makeGate, yield* makeGate];
        const waiting = yield* manager
          .holdForTurnStart(
            { providerSessionId, providerThreadId: providerThread.id, runOrdinal: 1 },
            Deferred.succeed(baselineStarted, undefined).pipe(
              Effect.andThen(Deferred.await(baselineDone)),
            ),
          )
          .pipe(Effect.forkChild);

        yield* Deferred.await(baselineStarted);
        yield* TestClock.adjust("5 seconds");
        assert.isTrue(yield* manager.isLive(providerSessionId));

        if (outcome === "interrupted") yield* Fiber.interrupt(waiting);
        else {
          yield* Deferred.succeed(baselineDone, undefined);
          yield* Fiber.join(waiting);
        }
        yield* TestClock.adjust("2 seconds");
        assert.isFalse(yield* manager.isLive(providerSessionId));
      }),
    ),
);

it.effect("ProviderSessionManagerV2 interrupts event subscriptions on server shutdown", () =>
  withSessionManager(
    { idleTimeoutMs: 60_000 },
    Effect.fn("test.shutdownSubscriptions")(function* ({ state, manager }) {
      const { providerSessionId, runtime } = yield* openSeededSession(
        tid("thread-psm-shutdown-subscription"),
      );
      const [buffered, active] = [
        yield* runtime.subscribeEvents!(),
        yield* runtime.subscribeEvents!(),
      ];
      yield* Queue.offer(
        yield* eventQueueFor(state, providerSessionId),
        sessionUpdatedEvent(runtime),
      );
      assert.isTrue(Option.isSome(yield* active.events.pipe(Stream.runHead)));

      yield* manager.shutdown;

      const exit = yield* buffered.events.pipe(Stream.runCollect, Effect.exit);
      assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
    }),
  ),
);

it.effect("ProviderSessionManagerV2 drains subscribers when the provider stops", () =>
  Effect.gen(function* () {
    const unloads = yield* Queue.unbounded<string>();
    yield* withSessionManager(
      { idleTimeoutMs: 60_000, unloads },
      Effect.fn("test.drainOnStop")(function* ({ state, getState, manager, idAllocator }) {
        const { providerSessionId, runtime, now } = yield* openSeededSession(
          tid("thread-psm-provider-stop"),
        );
        const subscription = yield* runtime.subscribeEvents!();
        const collected = yield* subscription.events.pipe(Stream.runCollect, Effect.forkScoped);
        const queue = yield* eventQueueFor(state, providerSessionId);
        yield* Queue.offer(
          queue,
          turnTerminalEvent(
            idAllocator,
            idAllocator.derive.providerThread({
              driver: CODEX_DRIVER,
              nativeThreadId: "provider-stop-thread",
            }),
            "provider-stop-turn",
          ),
        );
        yield* Queue.offer(
          queue,
          sessionUpdatedEvent(runtime, { status: "stopped", updatedAt: now }),
        );
        yield* Queue.end(queue);

        assert.deepEqual(
          Array.from(yield* Fiber.join(collected), (e) => e.type),
          ["turn.terminal", "provider_session.updated"],
        );
        assert.equal(yield* Queue.take(unloads), "close");
        assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));
        assert.equal((yield* getState).closeCount, 1);
      }),
    );
  }),
);

it.effect(
  "ProviderSessionManagerV2 sweeps a released thread's cut-off tool calls once, not once per subscriber",
  () =>
    Effect.gen(function* () {
      const sweeps: ToolCallSweepGate = {
        arrivals: yield* Queue.unbounded<ThreadId>(),
        gate: yield* makeGate,
      };
      yield* withSessionManager(
        { idleTimeoutMs: 60_000, toolCallSweepGate: sweeps },
        Effect.fn("test.releaseSweep")(function* ({ state, idAllocator }) {
          const eventSink = yield* EventSink.EventSinkV2;
          const { threadId, providerSessionId, now } = yield* seedThread(
            tid("thread-psm-release-sweep"),
          );
          yield* eventSink.write({
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId }),
                type: "provider-thread.updated",
                threadId,
                driver: CODEX_DRIVER,
                occurredAt: now,
                payload: makeProviderThread(idAllocator, threadId, providerSessionId, now),
              },
            ],
          });
          const runtime = yield* openSession(threadId, providerSessionId);
          const consumers = yield* Effect.forEach(Array.from({ length: 4 }), () =>
            runtime.subscribeEvents!().pipe(
              Effect.flatMap((s) => s.events.pipe(Stream.runDrain, Effect.exit, Effect.forkScoped)),
            ),
          );
          const queue = yield* eventQueueFor(state, providerSessionId);
          yield* Queue.offer(
            queue,
            sessionUpdatedEvent(runtime, { status: "stopped", updatedAt: now }),
          );
          yield* Queue.end(queue);
          yield* Effect.forEach(consumers, Fiber.join, { discard: true });
          // Every subscriber has closed, so each post-drain sweep has been started.
          yield* Effect.yieldNow;

          // One sweep for the release records and one post-drain sweep for the single thread.
          const sweepsStarted = yield* Queue.size(sweeps.arrivals);
          yield* Deferred.succeed(sweeps.gate, undefined);
          assert.isAtMost(sweepsStarted, 2);
        }),
      );
    }),
);

it.effect(
  "ProviderSessionManagerV2 issues MCP credentials before opening and revokes them on close or terminal detach",
  () =>
    Effect.gen(function* () {
      const mcpConfigs = yield* Ref.make<
        ReadonlyArray<McpProviderSession.McpProviderSessionConfig | undefined>
      >([]);
      yield* withSessionManager(
        { idleTimeoutMs: 1_000, mcpConfigs },
        Effect.fn("test.mcpCredentials")(function* ({ manager }) {
          const registry = yield* McpSessionRegistry.McpSessionRegistry;
          const mcpSessions = yield* McpProviderSessions.McpProviderSessions;

          const first = yield* openSeededSession(tid("thread-psm-mcp"));
          const captured = (yield* Ref.get(mcpConfigs))[0];
          assert.deepInclude(captured, {
            threadId: first.threadId,
            providerInstanceId: modelSelection.instanceId,
            endpoint: "http://127.0.0.1:43123/mcp",
          });
          const token = extractBearerToken(captured);
          assert.isDefined(token);
          const resolved = yield* registry.resolve(token!);
          assert.equal(resolved?.thread.threadId, first.threadId);
          assert.deepEqual(
            resolved?.capabilities,
            new Set(["preview", "orchestration", "worktree", "pull-requests", "issues"]),
          );
          assert.isFalse(yield* captured!.hasPendingWake!);

          yield* manager.close(first.providerSessionId);
          assert.isUndefined(yield* mcpSessions.read(first.threadId));
          assert.isUndefined(yield* registry.resolve(token!));

          const second = yield* openSeededSession(tid("thread-psm-terminal-detach"));
          const detachToken = extractBearerToken((yield* Ref.get(mcpConfigs)).at(-1));
          assert.isDefined(yield* registry.resolve(detachToken!));

          yield* manager.detach({
            providerSessionId: second.providerSessionId,
            threadId: second.threadId,
            detail: "Thread deleted.",
            revokeMcpCredential: true,
          });
          assert.isUndefined(yield* registry.resolve(detachToken!));
          assert.isUndefined(yield* mcpSessions.read(second.threadId));
        }),
      );
    }),
);

it.effect("ProviderSessionManagerV2 enforces browser and device MCP capability gates", () =>
  Effect.gen(function* () {
    const browserOff = yield* runMcpAccessScenario({ enableAgentBrowserAccess: false }, false);
    assert.equal(browserOff.captured?.browserToolsAvailable, false);
    assert.deepEqual(
      browserOff.resolved?.capabilities,
      new Set(["orchestration", "worktree", "pull-requests", "issues"]),
    );

    const projectOptOut = yield* runMcpAccessScenario({
      enableAgentBrowserAccess: true,
      projectSettingsOverrides: { [MCP_ACCESS_PROJECT_ID]: { enableAgentBrowserAccess: false } },
    });
    assert.equal(projectOptOut.captured?.browserToolsAvailable, false);

    for (const [label, settings, projectExists] of [
      ["global", { enableAgentDeviceAccess: true }, true],
      [
        "project",
        {
          projectSettingsOverrides: {
            [MCP_ACCESS_PROJECT_ID]: {
              enableAgentBrowserAccess: false,
              enableAgentDeviceAccess: true,
            },
          },
        },
        true,
      ],
      ["missing project", { enableAgentDeviceAccess: true }, false],
    ] as const) {
      const { captured } = yield* runMcpAccessScenario(
        {
          enableAgentBrowserAccess: false,
          enableDeviceSupport: false,
          projectSettingsOverrides: {
            [MCP_ACCESS_PROJECT_ID]: { enableAgentBrowserAccess: false },
          },
          ...settings,
        },
        projectExists,
      );
      assert.isFalse(
        captured?.capabilities?.has("device"),
        `${label} granted device tools with device support off`,
      );
    }
  }),
);

it.effect.each([
  { name: "default load key", normalizeThreadLoadModelSelection: undefined },
  {
    name: "Codex load key",
    normalizeThreadLoadModelSelection: normalizeCodexThreadLoadModelSelection,
  },
])(
  "ProviderSessionManagerV2 opens one shared runtime, broadcasts events, and detaches threads independently ($name)",
  ({ normalizeThreadLoadModelSelection }) =>
    withSessionManager(
      {
        idleTimeoutMs: 1_000,
        ...(normalizeThreadLoadModelSelection ? { normalizeThreadLoadModelSelection } : {}),
        serverSettingsLayer: ServerSettings.layerTest(),
      },
      Effect.fn("test.sharedRuntime")(function* ({ state, getState, manager, idAllocator }) {
        const eventSink = yield* EventSink.EventSinkV2;
        const projectId = yield* idAllocator.allocate.project({
          fixtureName: "psm-shared-runtime",
        });
        const [firstThreadId, secondThreadId] = [
          yield* idAllocator.allocate.thread({ fixtureName: "psm-shared-runtime-a", projectId }),
          yield* idAllocator.allocate.thread({ fixtureName: "psm-shared-runtime-b", projectId }),
        ];
        const providerSessionId = idAllocator.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        });

        const { now } = yield* seedThread(firstThreadId);
        yield* seedThread(secondThreadId);
        const [firstProviderThread, secondProviderThread] = [
          makeProviderThread(idAllocator, firstThreadId, providerSessionId, now),
          makeProviderThread(
            idAllocator,
            secondThreadId,
            providerSessionId,
            now,
            "native-thread-second",
          ),
        ];
        const firstRunId = idAllocator.derive.run({ threadId: firstThreadId, ordinal: 1 });
        yield* eventSink.write({
          events: [
            {
              id: yield* idAllocator.allocate.event({ threadId: firstThreadId }),
              type: "provider-thread.updated",
              threadId: firstThreadId,
              driver: CODEX_DRIVER,
              occurredAt: now,
              payload: firstProviderThread,
            },
            {
              id: yield* idAllocator.allocate.event({ threadId: firstThreadId }),
              type: "provider-turn.updated",
              threadId: firstThreadId,
              runId: firstRunId,
              driver: CODEX_DRIVER,
              occurredAt: now,
              payload: {
                id: idAllocator.derive.providerTurn({
                  driver: CODEX_DRIVER,
                  nativeTurnId: "native-turn-shared-runtime-a",
                }),
                providerThreadId: firstProviderThread.id,
                nodeId: idAllocator.derive.rootNode({ runId: firstRunId }),
                runAttemptId: null,
                nativeTurnRef: null,
                ordinal: 1,
                status: "running",
                startedAt: now,
                completedAt: null,
              },
            },
          ],
        });
        const [firstRuntime, secondRuntime] = [
          yield* openSession(firstThreadId, providerSessionId),
          yield* openSession(secondThreadId, providerSessionId),
        ];
        assert.strictEqual(firstRuntime, secondRuntime);
        assert.equal((yield* getState).openCount, 1);

        const resumeSecond = (
          selection: ModelSelection = {
            ...modelSelection,
            options: [{ id: "reasoningEffort", value: "medium" }],
          },
          policy: ProviderAdapter.ProviderAdapterV2RuntimePolicy = runtimePolicy,
        ) =>
          secondRuntime.resumeThread({
            providerThread: secondProviderThread,
            threadId: secondThreadId,
            modelSelection: selection,
            runtimePolicy: policy,
          });

        yield* resumeSecond();
        yield* resumeSecond();
        assert.equal((yield* getState).resumeCount, 1);
        let resumeCount = 1;
        const turnEvents = yield* eventQueueFor(state, providerSessionId);
        for (const [index, effort] of ["medium", "high", "medium"].entries()) {
          const selection = {
            ...modelSelection,
            options: [{ id: "reasoningEffort", value: effort }],
          } satisfies ModelSelection;
          yield* resumeSecond(selection);
          const ordinal = index + 1;
          yield* startTestTurn({
            runtime: secondRuntime,
            threadId: secondThreadId,
            providerThread: secondProviderThread,
            ordinal,
            selection,
          });
          const subscription = yield* secondRuntime.subscribeEvents!();
          const terminal = yield* subscription.events.pipe(
            Stream.filter((e) => e.type === "turn.terminal"),
            Stream.runHead,
            Effect.forkScoped,
          );
          yield* Queue.offer(
            turnEvents,
            turnTerminalEvent(
              idAllocator,
              secondProviderThread.id,
              `native-effort-turn-${ordinal}`,
              ordinal,
            ),
          );
          yield* Fiber.join(terminal);
          if (!normalizeThreadLoadModelSelection && index > 0) resumeCount++;
          assert.equal((yield* getState).resumeCount, resumeCount, `${effort} effort reload`);
        }
        yield* resumeSecond({ ...modelSelection, model: "gpt-5.4-mini" });
        assert.equal((yield* getState).resumeCount, ++resumeCount);
        yield* resumeSecond();
        assert.equal((yield* getState).resumeCount, ++resumeCount);

        const [firstSub, secondSub] = yield* Effect.all([
          firstRuntime.subscribeEvents!(),
          firstRuntime.subscribeEvents!(),
        ]);
        yield* Queue.offer(turnEvents, sessionUpdatedEvent(firstRuntime));
        const received = yield* Effect.all([
          firstSub.events.pipe(Stream.runHead),
          secondSub.events.pipe(Stream.runHead),
        ]);
        assert.isTrue(
          received.every((e) => Option.isSome(e) && e.value.type === "provider_session.updated"),
        );

        yield* manager.detach({ providerSessionId, threadId: secondThreadId });
        yield* openSession(secondThreadId, providerSessionId);
        yield* resumeSecond();
        assert.equal((yield* getState).resumeCount, ++resumeCount);
        assert.deepEqual((yield* getState).unloadedNativeThreadIds, []);

        for (const [name, selection, policy] of [
          [
            "other model options",
            { ...modelSelection, options: [{ id: "serviceTier", value: "priority" }] },
            runtimePolicy,
          ],
          ["runtime policy", modelSelection, { ...runtimePolicy, interactionMode: "plan" }],
        ] as const) {
          const before = (yield* getState).resumeCount;
          yield* resumeSecond(selection, policy);
          assert.equal((yield* getState).resumeCount, before + 1, `${name} did not reload`);
        }

        yield* manager.detach({ providerSessionId, threadId: firstThreadId });
        assert.isTrue(Option.isSome(yield* manager.get(providerSessionId)));
        assert.deepInclude(yield* getState, {
          closeCount: 0,
          interruptCount: 1,
          unloadedNativeThreadIds: ["native-thread"],
        });

        yield* manager.detach({ providerSessionId, threadId: secondThreadId });
        yield* TestClock.adjust("1 second");
        yield* Effect.yieldNow;
        assert.equal((yield* getState).closeCount, 1);
      }),
    ),
);

it.effect(
  "ProviderSessionManagerV2 rejects a second thread when the provider runtime is exclusive",
  () =>
    withSessionManager(
      {
        idleTimeoutMs: 1_000,
        capabilities: ExclusiveCapabilities,
        serverSettingsLayer: ServerSettings.layerTest(),
      },
      Effect.fn("test.exclusiveRuntime")(function* ({ getState }) {
        const first = yield* openSeededSession(tid("thread-psm-exclusive-a"));
        const second = yield* seedThread(tid("thread-psm-exclusive-b"));
        const error = yield* openSession(second.threadId, first.providerSessionId).pipe(
          Effect.flip,
        );
        assert.equal(error._tag, "ProviderSessionOpenError");
        assert.equal((yield* getState).openCount, 1);
      }),
    ),
);

it.effect.each(["missing", "file"] as const)(
  "rejects a %s workspace before opening a provider session",
  (workspaceState) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const root = yield* fileSystem.makeTempDirectoryScoped();
      const cwd = `${root}/workspace`;
      if (workspaceState === "file") yield* fileSystem.writeFileString(cwd, "not a directory");
      yield* withSessionManager(
        { idleTimeoutMs: 60_000 },
        Effect.fn("test.invalidWorkspace")(function* ({ manager, getState }) {
          const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
          const { threadId, providerSessionId } = yield* seedThread(
            tid(`thread-${workspaceState}-workspace`),
          );
          const error = yield* openSession(threadId, providerSessionId, {
            ...runtimePolicy,
            cwd,
          }).pipe(Effect.flip);
          assert.instanceOf(error, ProviderWorkspaceMissingError);
          assert.equal(error.message, missingWorkspaceMessage(cwd));
          assert.equal((yield* getState).openCount, 0);
          assert.isTrue(Option.isNone(yield* manager.get(providerSessionId)));
          assert.deepEqual(
            (yield* projectionStore.getThreadProjection(threadId)).providerSessions,
            [],
          );
        }),
      );
    }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

// regression: #49432 the four-hour idle pin cap killed background work that dies with its process
it.effect(
  "ProviderSessionManagerV2 defers idle release while an attached thread has a listening agent server, and releases on stop or detach",
  () =>
    Effect.gen(function* () {
      const listeningThreads = yield* Ref.make<ReadonlySet<ThreadId>>(new Set());
      const probes = yield* Queue.unbounded<boolean>();
      const eventStreamsEnded = yield* Queue.unbounded<ProviderSessionId>();

      yield* withSessionManager(
        {
          capabilities: ExclusiveCapabilities,
          idleTimeoutMs: 60_000,
          maxIdlePinMs: 2 * 60_000,
          backgroundTasksEndWithProcess: false,
          eventStreamsEnded,
          portDiscoveryLayer: PortScanner.layerTestWith({
            hasAgentServerForThreads: (threadIds) =>
              Ref.get(listeningThreads).pipe(
                Effect.map((active) => [...threadIds].some((id) => active.has(id))),
                Effect.tap((found) => Queue.offer(probes, found)),
              ),
          }),
        },
        Effect.fn("test.listeningServerPin")(function* ({ manager, getState }) {
          const { threadId, providerSessionId } = yield* seedThread(
            tid("thread-psm-dev-server-pin"),
          );
          yield* Ref.set(listeningThreads, new Set([threadId]));
          yield* openSession(threadId, providerSessionId);

          const nextIdleCheck = TestClock.adjust("1 minute").pipe(
            Effect.andThen(
              Effect.raceFirst(
                Queue.take(probes).pipe(Effect.as("probed" as const)),
                Queue.take(eventStreamsEnded).pipe(Effect.as("released" as const)),
              ),
            ),
          );

          // Stays alive across idle checks even past maxIdlePinMs while the dev server listens.
          for (let minute = 0; minute < 5; minute += 1) {
            assert.equal(yield* nextIdleCheck, "probed");
          }
          assert.isTrue(yield* manager.isLive(providerSessionId));
          assert.equal((yield* getState).closeCount, 0);

          // Once the dev server stops, the next idle check releases the session.
          yield* Ref.set(listeningThreads, new Set());
          assert.equal(yield* nextIdleCheck, "probed");
          assert.equal(yield* Queue.take(eventStreamsEnded), providerSessionId);
          assert.isFalse(yield* manager.isLive(providerSessionId));
          assert.equal((yield* getState).closeCount, 1);

          // Explicit detach (settle/archive) still releases immediately even while a server listens.
          yield* Ref.set(listeningThreads, new Set([threadId]));
          yield* openSession(threadId, providerSessionId);
          assert.isTrue(yield* manager.isLive(providerSessionId));
          yield* manager.detach({ providerSessionId, threadId, detail: "Thread settled." });
          assert.isFalse(yield* manager.isLive(providerSessionId));
          assert.equal((yield* getState).closeCount, 2);
        }),
      );
    }),
);
