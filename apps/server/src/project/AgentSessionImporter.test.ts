import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  type AgentSessionSource,
  type ServerSettingsError,
  EventId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  MessageId,
  NodeId,
  ProviderTurnId,
  RunId,
  ThreadId,
  type ApplicationStoredEvent,
  type OrchestrationV2AppThread,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as ServerConfig from "../config.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as LegacyV1ThreadImporter from "../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as NativeHistorySync from "../orchestration-v2/NativeHistorySync.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadViewers from "../orchestration-v2/ThreadViewers.ts";
import * as TurnItemPositionStore from "../orchestration-v2/TurnItemPositionStore.ts";
import { CLAUDE_MODEL_SELECTION, CODEX_MODEL_SELECTION } from "../../testkit/fixtures/shared.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ProviderSessionRuntime from "../persistence/ProviderSessionRuntime.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ImportedHistory from "../orchestration-v2/importedHistory.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as AgentSessionImporter from "./AgentSessionImporter.ts";
import * as AgentSessionScanner from "./AgentSessionScanner.ts";
import * as ProjectEnrichmentService from "./ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "./ProjectFaviconResolver.ts";
import * as ProjectService from "./ProjectService.ts";
import * as RepositoryIdentityResolver from "./RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "./T3ProjectFileLoader.ts";

const projectId = ProjectId.make("agent-session-import-project");
const timestamp = "2026-09-01T10:00:00.000Z";
const now = DateTime.makeUnsafe(timestamp);
const stores = Layer.mergeAll(
  EventStore.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));
const persistence = Layer.mergeAll(
  stores,
  EventSink.layer.pipe(Layer.provide(stores)),
  ProviderSessionRuntime.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
  IdAllocator.layer,
  ProjectionMaintenance.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
).pipe(Layer.provideMerge(NodeCrypto.layerSecureRandom));

function candidate(
  modelSelection: typeof CODEX_MODEL_SELECTION,
  providerSessionId: string,
  provider: AgentSessionSource = "codex",
) {
  const providerInstanceId = modelSelection.instanceId;
  return {
    _tag: "Importable" as const,
    source: {
      provider,
      providerInstanceId,
      providerSessionId,
      filePath: `/tmp/${providerInstanceId}/${providerSessionId}.jsonl`,
      size: 100,
      mtimeMs: 2,
      device: 3,
      inode: 4,
      birthtimeMs: 1,
    },
    thread: {
      source: provider,
      providerInstanceId,
      providerSessionId,
      title: "Imported thread",
      model: modelSelection.model,
      createdAt: timestamp,
      updatedAt: timestamp,
      omittedMessageCount: 0,
      messages: [
        { role: "user" as const, text: "Fix it", createdAt: timestamp },
        { role: "assistant" as const, text: "Fixed", createdAt: timestamp },
      ],
    },
    worktree: null as { path: string; branch: string | null } | null,
  } satisfies AgentSessionScanner.AgentSessionRecentThread;
}

const PI_MODEL_SELECTION = { instanceId: ProviderInstanceId.make("pi"), model: "default" };

// Pi threads are owned by their session file path, not the session UUID.
const nativeId = ({ source }: ReturnType<typeof candidate>) =>
  source.provider === "pi" ? source.filePath : source.providerSessionId;

function importId(source: ReturnType<typeof candidate>) {
  return ThreadId.make(
    `import:${source.source.providerInstanceId}:${source.source.providerSessionId}`,
  );
}

const seedOwner = Effect.fn(function* (
  source: ReturnType<typeof candidate>,
  lifecycle: "active" | "archived" | "deleted" = "active",
) {
  const sink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const { providerInstanceId, providerSessionId, provider } = source.source;
  const nativeThreadId = nativeId(source);
  const threadId = ThreadId.make(`owner:${providerInstanceId}:${providerSessionId}`);
  const driver = ProviderDriverKind.make(provider);
  const providerThread: OrchestrationV2ProviderThread = {
    id: ids.derive.providerThread({ driver, nativeThreadId }),
    driver,
    providerInstanceId,
    providerSessionId: null,
    appThreadId: threadId,
    ownerNodeId: null,
    nativeThreadRef: { driver, nativeId: nativeThreadId, strength: "strong" },
    nativeConversationHeadRef: null,
    status: "idle",
    firstRunOrdinal: 1,
    lastRunOrdinal: 1,
    handoffIds: [],
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
  };
  const thread: OrchestrationV2AppThread = {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId,
    title: "Native thread",
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: source.thread.model },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: providerThread.id,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: lifecycle === "archived" ? now : null,
    deletedAt: lifecycle === "deleted" ? now : null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
  };
  yield* sink.write({
    events: [
      {
        id: EventId.make(`${threadId}:created`),
        type: "thread.created",
        threadId,
        occurredAt: now,
        payload: thread,
      },
      {
        id: EventId.make(`${threadId}:provider`),
        type: "provider-thread.updated",
        threadId,
        occurredAt: now,
        payload: providerThread,
      },
    ],
  });
  return threadId;
});

const makeSnapshotRuntime = (
  input: ProviderAdapter.ProviderAdapterOpenSessionInput,
  readThreadSnapshot: ProviderAdapter.ProviderAdapterSessionRuntime["readThreadSnapshot"],
): ProviderAdapter.ProviderAdapterSessionRuntime => ({
  instanceId: CODEX_MODEL_SELECTION.instanceId,
  driver: ProviderDriverKind.make("codex"),
  providerSessionId: input.providerSessionId,
  providerSession: {
    id: input.providerSessionId,
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: CODEX_MODEL_SELECTION.instanceId,
    status: "ready",
    cwd: input.runtimePolicy.cwd ?? "/workspace/project",
    model: CODEX_MODEL_SELECTION.model,
    capabilities: CodexProviderCapabilities,
    createdAt: now,
    updatedAt: now,
    lastError: null,
  },
  events: Stream.empty,
  ensureThread: () => Effect.die("unused in AgentSessionImporter tests"),
  resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
  startTurn: () => Effect.die("unused in AgentSessionImporter tests"),
  steerTurn: () => Effect.die("unused in AgentSessionImporter tests"),
  interruptTurn: () => Effect.die("unused in AgentSessionImporter tests"),
  respondToRuntimeRequest: () => Effect.die("unused in AgentSessionImporter tests"),
  readThreadSnapshot,
  rollbackThread: () => Effect.die("unused in AgentSessionImporter tests"),
  forkThread: () => Effect.die("unused in AgentSessionImporter tests"),
});

const makeSnapshotAdapter = (
  openSession: ProviderAdapter.ProviderAdapter["Service"]["openSession"],
): ProviderAdapter.ProviderAdapter["Service"] => ({
  instanceId: CODEX_MODEL_SELECTION.instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession,
});

const makeImporter = Effect.fn(function* (
  candidates: ReadonlyArray<AgentSessionScanner.AgentSessionRecentThread>,
  beforeTransaction: Effect.Effect<void> = Effect.void,
  getAdapter?: ProviderAdapterRegistry.ProviderAdapterRegistryV2Shape["get"],
  threadCommands?: ThreadCommandExecutor.ThreadCommandExecutor["Service"],
  settings: Layer.Layer<
    ServerSettings.ServerSettingsService,
    ServerSettingsError
  > = ServerSettings.layerTest(),
) {
  const sql = yield* SqlClient.SqlClient;
  const events = yield* EventStore.EventStoreV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const published: Array<ApplicationStoredEvent> = [];
  const layerDatabase = Layer.succeed(SqlClient.SqlClient, sql);
  const layerNode = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const layerWorkspacePaths = WorkspacePaths.layer.pipe(Layer.provide(NodeServices.layer));
  const layerConfig = ServerConfig.layerTest("/workspace/project", {
    prefix: "t3-agent-importer-",
  }).pipe(Layer.provide(layerNode));
  const layerProjectStore = ProjectStore.layer.pipe(Layer.provide(layerDatabase));
  const layerSeedProject = Layer.effectDiscard(
    Effect.gen(function* () {
      const store = yield* ProjectStore.ProjectStoreV2;
      yield* store.apply({
        type: "project.created",
        eventId: EventId.make(`seed:project:${projectId}`),
        sequence: 1,
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: timestamp,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        payload: {
          projectId,
          title: "Project",
          workspaceRoot: "/workspace/project",
          defaultModelSelection: null,
          scripts: [],
          createdAt: timestamp,
          updatedAt: timestamp,
        },
      });
    }),
  ).pipe(Layer.provide(layerProjectStore));
  const baseSinkLayer = Layer.fresh(EventSink.layerFromStores).pipe(
    Layer.provide(
      Layer.mergeAll(
        layerDatabase,
        layerProjectStore,
        CommandReceiptStore.layer.pipe(
          Layer.provide(NodeCrypto.layerDigest),
          Layer.provide(layerDatabase),
        ),
        EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
        TurnItemPositionStore.layer.pipe(Layer.provide(layerDatabase)),
        ThreadViewers.layer,
        Layer.succeed(ProjectionStore.ProjectionStoreV2, projections),
        Layer.succeed(EventStore.EventStoreV2, {
          ...events,
          publishCommitted: (batch) =>
            events.publishCommitted(batch).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  published.push(...batch);
                }),
              ),
            ),
        }),
      ),
    ),
  );
  const sinkLayer = Layer.effect(
    EventSink.EventSinkV2,
    Effect.map(EventSink.EventSinkV2, (sink) => ({
      ...sink,
      write: (input) => beforeTransaction.pipe(Effect.andThen(sink.write(input))),
    })),
  ).pipe(Layer.provide(baseSinkLayer));
  const layerProjectService = ProjectService.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerProjectStore,
        layerSeedProject,
        Layer.succeed(ProjectionStore.ProjectionStoreV2, projections),
        baseSinkLayer,
        Layer.succeed(IdAllocator.IdAllocatorV2, yield* IdAllocator.IdAllocatorV2),
        LegacyV1ThreadImporter.layer.pipe(Layer.provide(baseSinkLayer)),
        layerConfig,
        settings,
        ProjectEnrichmentService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
                resolve: () => Effect.succeed(null),
              }),
              ProjectFaviconResolver.layer.pipe(
                Layer.provide(
                  Layer.mergeAll(
                    layerWorkspacePaths,
                    T3ProjectFileLoader.layer.pipe(Layer.provide(NodeServices.layer)),
                    NodeServices.layer,
                  ),
                ),
              ),
            ),
          ),
        ),
      ).pipe(
        Layer.provideMerge(layerDatabase),
        Layer.provideMerge(layerWorkspacePaths),
        Layer.provideMerge(layerNode),
      ),
    ),
  );
  const layerAdapterRegistry =
    getAdapter === undefined
      ? ProviderAdapterRegistry.layerFromAdapters([])
      : Layer.succeed(
          ProviderAdapterRegistry.ProviderAdapterRegistryV2,
          ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
            get: getAdapter,
            list: () => Effect.succeed([]),
          }),
        );
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name: "agent-session-importer" },
    layerAdapterRegistry,
    { databaseLayer: layerDatabase, runEffectWorker: false },
  );
  const context = yield* Layer.build(
    AgentSessionImporter.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          layerOrchestrator,
          layerProjectService,
          layerAdapterRegistry,
          sinkLayer,
          settings,
          Layer.succeed(IdAllocator.IdAllocatorV2, yield* IdAllocator.IdAllocatorV2),
          Layer.succeed(
            ProjectionMaintenance.ProjectionMaintenanceV2,
            yield* ProjectionMaintenance.ProjectionMaintenanceV2,
          ),
          Layer.succeed(
            ProviderSessionRuntime.ProviderSessionRuntimeRepository,
            yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository,
          ),
          Layer.succeed(
            AgentSessionScanner.AgentSessionScanner,
            AgentSessionScanner.AgentSessionScanner.of({
              scan: Effect.die("unused in AgentSessionImporter tests"),
              recentThreads: () => Stream.fromIterable(candidates),
            }),
          ),
          Layer.succeed(
            ThreadCommandExecutor.ThreadCommandExecutor,
            threadCommands ?? (yield* ThreadCommandExecutor.make),
          ),
        ),
      ),
    ),
  );
  const importer = Context.get(context, AgentSessionImporter.AgentSessionImporter);
  return {
    run: importer.importRecentAgentThreads({ projectId }),
    importNativeHistory: importer.importNativeHistory,
    published,
  };
});

const runtimeOf = Effect.fn(function* (threadId: ThreadId) {
  const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
  return (yield* runtimes.list()).find((runtime) => runtime.threadId === threadId);
});

it.effect(
  "ignores owned sessions, including archived and deleted threads, but imports other instances and unowned sessions",
  () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const events = yield* EventStore.EventStoreV2;
      const active = candidate(CODEX_MODEL_SELECTION, "active");
      const archived = candidate(
        CLAUDE_MODEL_SELECTION,
        "020e7f00-dce6-406b-8ec6-ed90498945d6",
        "claudeAgent",
      );
      const deleted = candidate(CODEX_MODEL_SELECTION, "deleted");
      const ownedPi = candidate(PI_MODEL_SELECTION, "owned-pi", "pi");
      const owners = [
        yield* seedOwner(active),
        yield* seedOwner(archived, "archived"),
        yield* seedOwner(deleted, "deleted"),
        yield* seedOwner(ownedPi),
      ];
      const before = yield* Effect.forEach(owners, (id) =>
        projections.getThreadRecords(id, ["providerThreads"]),
      );
      const otherInstance = candidate(
        { ...CLAUDE_MODEL_SELECTION, instanceId: ProviderInstanceId.make("claude-other") },
        archived.source.providerSessionId,
        "claudeAgent",
      );
      const unowned = candidate(CODEX_MODEL_SELECTION, "unowned");
      unowned.thread.omittedMessageCount = 1;
      unowned.worktree = { path: "/workspace/project/.claude/worktrees/feat ", branch: "feat" };
      const unownedPi = candidate(PI_MODEL_SELECTION, "unowned-pi", "pi");
      const importer = yield* makeImporter([
        active,
        archived,
        deleted,
        ownedPi,
        otherInstance,
        unowned,
        unownedPi,
      ]);

      expect(yield* importer.run).toEqual({ importedCount: 3, skippedCount: 0 });
      for (const source of [active, archived, deleted, ownedPi]) {
        const threadId = importId(source);
        expect(yield* Effect.option(projections.getThread(threadId))).toEqual(Option.none());
        expect(yield* events.read({ threadId }).pipe(Stream.runCollect)).toEqual([]);
        expect(yield* runtimeOf(threadId)).toBeUndefined();
      }
      expect(
        yield* Effect.forEach(owners, (id) =>
          projections.getThreadRecords(id, ["providerThreads"]),
        ),
      ).toEqual(before);
      expect(
        new Set(
          importer.published.flatMap((stored) =>
            "event" in stored ? [stored.event.threadId] : [],
          ),
        ),
      ).toEqual(new Set([importId(otherInstance), importId(unowned), importId(unownedPi)]));
      for (const source of [otherInstance, unowned, unownedPi]) {
        const threadId = importId(source);
        const records = yield* projections.getThreadRecords(threadId, [
          "messages",
          "turnItems",
          "providerThreads",
        ]);
        expect(records.messages.map((message) => message.text)).toEqual(["Fix it", "Fixed"]);
        const notices = records.turnItems.filter((item) => item.type === "system_notice");
        if (source === unowned) {
          expect(records.turnItems[0]).toBe(notices[0]);
          expect(notices).toMatchObject([
            {
              ordinal: 1,
              runId: null,
              message: expect.stringContaining("1 earlier message was not imported"),
            },
          ]);
        } else {
          expect(notices).toEqual([]);
        }
        expect(records.thread.historyOrigin).toBe("v1_import");
        expect(records.thread.worktreePath).toBe(source.worktree?.path ?? null);
        expect(records.thread.branch).toBe(source.worktree?.branch ?? null);
        expect(records.thread.activeProviderThreadId).toBe(records.providerThreads[0]?.id);
        expect(records.providerThreads[0]?.nativeThreadRef?.nativeId).toBe(nativeId(source));
        expect(yield* runtimeOf(threadId)).toMatchObject({
          providerInstanceId: source.source.providerInstanceId,
          resumeCursor:
            source.source.provider === "claudeAgent"
              ? { threadId, resume: source.source.providerSessionId }
              : { threadId: nativeId(source) },
          runtimePayload: {
            cwd: source.worktree?.path ?? "/workspace/project",
            importedTranscripts: [source.source],
          },
        });
      }
    }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect(
  "retries failed commits and runtime persistence without replaying committed history",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const events = yield* EventStore.EventStoreV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
      const source = candidate(CODEX_MODEL_SELECTION, "retry");
      const threadId = importId(source);
      const importer = yield* makeImporter([source]);
      yield* sql`CREATE TEMP TRIGGER fail_import BEFORE INSERT ON orchestration_events WHEN NEW.event_type = 'message.updated' BEGIN SELECT RAISE(ABORT, 'test publication failure'); END`;
      expect(yield* importer.run).toEqual({ importedCount: 0, skippedCount: 1 });
      expect(yield* events.read({ threadId }).pipe(Stream.runCollect)).toEqual([]);
      expect(yield* Effect.option(projections.getThread(threadId))).toEqual(Option.none());
      expect(yield* runtimes.list()).toEqual([]);
      expect(importer.published).toEqual([]);
      yield* sql`DROP TRIGGER fail_import`;

      yield* sql`CREATE TEMP TRIGGER fail_runtime BEFORE INSERT ON provider_session_runtime BEGIN SELECT RAISE(ABORT, 'test runtime failure'); END`;
      expect(yield* importer.run).toEqual({ importedCount: 0, skippedCount: 1 });
      const committed = yield* events.read({ threadId }).pipe(Stream.runCollect);
      expect(committed).toHaveLength(6);
      expect(importer.published).toHaveLength(6);
      expect(yield* runtimes.list()).toEqual([]);
      yield* sql`DROP TRIGGER fail_runtime`;

      expect(yield* importer.run).toEqual({ importedCount: 0, skippedCount: 0 });
      expect(yield* importer.run).toEqual({ importedCount: 0, skippedCount: 0 });
      expect(yield* events.read({ threadId }).pipe(Stream.runCollect)).toEqual(committed);
      expect(importer.published).toHaveLength(6);
      expect(
        (yield* projections.getThreadRecords(threadId, ["messages"])).messages.map(
          (message) => message.text,
        ),
      ).toEqual(["Fix it", "Fixed"]);
      expect(yield* runtimeOf(threadId)).toMatchObject({
        providerInstanceId: source.source.providerInstanceId,
        resumeCursor: { threadId: source.source.providerSessionId },
        runtimePayload: { importedTranscripts: [source.source] },
      });
    }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("counts only new threads when re-importing cached and recovered transcripts", () =>
  Effect.gen(function* () {
    const events = yield* EventStore.EventStoreV2;
    const cached = candidate(
      CLAUDE_MODEL_SELECTION,
      "020e7f00-dce6-406b-8ec6-ed90498945d6",
      "claudeAgent",
    );
    const recovered = candidate(CODEX_MODEL_SELECTION, "recovered");
    const initial = yield* makeImporter([cached, recovered]);
    expect(yield* initial.run).toEqual({ importedCount: 2, skippedCount: 0 });
    const before = yield* events.read({ threadId: importId(recovered) }).pipe(Stream.runCollect);
    // The file changed on disk but still holds the imported messages.
    recovered.source.size += 100;
    recovered.source.mtimeMs += 1;
    const duplicate = { ...recovered.source, filePath: "/tmp/duplicate.jsonl" };
    const fresh = candidate(CODEX_MODEL_SELECTION, "fresh");
    const repeated = yield* makeImporter([
      { _tag: "AlreadyImported", source: cached.source },
      recovered,
      { _tag: "Duplicate", source: duplicate },
      fresh,
      { _tag: "Skipped" },
    ]);

    expect(yield* repeated.run).toEqual({ importedCount: 1, skippedCount: 1 });
    expect(yield* events.read({ threadId: importId(recovered) }).pipe(Stream.runCollect)).toEqual(
      before,
    );
    expect(
      new Set(
        repeated.published.flatMap((stored) => ("event" in stored ? [stored.event.threadId] : [])),
      ),
    ).toEqual(new Set([importId(fresh)]));
    expect(yield* runtimeOf(importId(recovered))).toMatchObject({
      runtimePayload: { importedTranscripts: [recovered.source, duplicate] },
    });
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("re-import brings a continued transcript into an import thread with no runs", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const first = candidate(
      CLAUDE_MODEL_SELECTION,
      "7a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
      "claudeAgent",
    );
    const threadId = importId(first);
    yield* (yield* makeImporter([first])).run;
    expect((yield* projections.getThreadRecords(threadId, ["runs"])).runs).toEqual([]);

    const continued = candidate(
      CLAUDE_MODEL_SELECTION,
      first.source.providerSessionId,
      "claudeAgent",
    );
    continued.source.size = 200;
    continued.source.mtimeMs = 3;
    continued.thread.messages.push(
      { role: "user", text: "Continue in the terminal", createdAt: timestamp },
      { role: "assistant", text: "Continued in the terminal", createdAt: timestamp },
    );

    expect(yield* (yield* makeImporter([continued])).run).toMatchObject({ skippedCount: 0 });
    expect(
      (yield* projections.getThreadRecords(threadId, ["messages"])).messages.map(
        (message) => message.text,
      ),
    ).toEqual(["Fix it", "Fixed", "Continue in the terminal", "Continued in the terminal"]);
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("re-import brings back a deleted import thread with its continued transcript", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sink = yield* EventSink.EventSinkV2;
    const first = candidate(
      CLAUDE_MODEL_SELECTION,
      "8b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e",
      "claudeAgent",
    );
    const threadId = importId(first);
    yield* (yield* makeImporter([first])).run;
    const { thread } = yield* projections.getThreadRecords(threadId, []);
    yield* sink.write({
      events: [
        {
          id: EventId.make(`${threadId}:deleted`),
          type: "thread.deleted",
          threadId,
          providerInstanceId: thread.providerInstanceId,
          occurredAt: now,
          payload: { ...thread, deletedAt: now, updatedAt: now },
        },
      ],
    });
    const continued = candidate(
      CLAUDE_MODEL_SELECTION,
      first.source.providerSessionId,
      "claudeAgent",
    );
    continued.source.size = 200;
    continued.source.mtimeMs = 3;
    continued.thread.messages.push(
      { role: "user", text: "Continue in the terminal", createdAt: timestamp },
      { role: "assistant", text: "Continued in the terminal", createdAt: timestamp },
    );

    yield* (yield* makeImporter([continued])).run;
    const reimported = yield* projections.getThreadRecords(threadId, ["messages"]);
    expect({
      deletedAt: reimported.thread.deletedAt,
      messages: reimported.messages.map((message) => message.text),
    }).toEqual({
      deletedAt: null,
      messages: ["Fix it", "Fixed", "Continue in the terminal", "Continued in the terminal"],
    });
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("re-import leaves an import thread that has runs at its stored messages", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sink = yield* EventSink.EventSinkV2;
    const first = candidate(CODEX_MODEL_SELECTION, "continued-in-t3");
    const threadId = importId(first);
    yield* (yield* makeImporter([first])).run;
    const { thread } = yield* projections.getThreadRecords(threadId, []);
    yield* sink.write({
      events: [
        {
          id: EventId.make(`${threadId}:run`),
          type: "run.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: RunId.make(`${threadId}:run`),
            threadId,
            ordinal: 1,
            providerInstanceId: thread.providerInstanceId,
            modelSelection: thread.modelSelection,
            providerThreadId: null,
            userMessageId: MessageId.make(`${threadId}:prompt`),
            rootNodeId: null,
            activeAttemptId: null,
            status: "queued",
            requestedAt: now,
            startedAt: null,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ],
    });
    const continued = candidate(CODEX_MODEL_SELECTION, first.source.providerSessionId);
    continued.source.size = 200;
    continued.source.mtimeMs = 3;
    continued.thread.messages.push(
      { role: "user", text: "Continue outside T3", createdAt: timestamp },
      { role: "assistant", text: "Native continuation", createdAt: timestamp },
    );

    expect(yield* (yield* makeImporter([continued])).run).toMatchObject({ skippedCount: 1 });
    expect(
      (yield* projections.getThreadRecords(threadId, ["messages"])).messages.map(
        (message) => message.text,
      ),
    ).toEqual(["Fix it", "Fixed"]);

    // A turn run here, then a transcript window that no longer reaches back to "Fixed".
    const turn = [
      { role: "user" as const, text: "Continue here", createdAt: timestamp },
      { role: "assistant" as const, text: "Continued here", createdAt: timestamp },
    ];
    yield* sink.write({
      events: turn.flatMap((message, index) =>
        ImportedHistory.importedMessageEvents({
          prefix: "turn",
          threadId,
          index: index + 2,
          message,
        }),
      ),
    });
    const windowed = candidate(CODEX_MODEL_SELECTION, first.source.providerSessionId);
    windowed.source.size = 300;
    windowed.source.mtimeMs = 4;
    windowed.thread.messages.splice(1, 1, ...turn);

    expect(yield* (yield* makeImporter([windowed])).run).toEqual({
      importedCount: 0,
      skippedCount: 0,
    });
    expect(
      (yield* projections.getThreadRecords(threadId, ["messages"])).messages.map(
        (message) => message.text,
      ),
    ).toEqual(["Fix it", "Fixed", "Continue here", "Continued here"]);
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

const nativeHistorySync = Effect.fn("test.nativeHistorySync")(function* (
  adapter: Partial<ProviderAdapter.ProviderAdapter["Service"]>,
) {
  const sink = yield* EventSink.EventSinkV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  return Context.get(
    yield* Layer.build(
      NativeHistorySync.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(EventSink.EventSinkV2, sink),
            Layer.succeed(ProjectionStore.ProjectionStoreV2, projections),
            Layer.succeed(
              ProviderAdapterRegistry.ProviderAdapterRegistryV2,
              ProviderAdapterRegistry.ProviderAdapterRegistryV2.of({
                get: () => Effect.succeed(adapter as ProviderAdapter.ProviderAdapter["Service"]),
                list: () => Effect.succeed([]),
              }),
            ),
            ThreadCommandExecutor.layer,
          ),
        ),
      ),
    ),
    NativeHistorySync.NativeHistorySync,
  ).sync;
});

it.effect("keeps each thread's outside exchange when two sessions repeat a native message id", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sink = yield* EventSink.EventSinkV2;
    const driver = ProviderDriverKind.make("codex");
    const threadIds = [
      yield* seedOwner(candidate(CODEX_MODEL_SELECTION, "repeated-native-id-one")),
      yield* seedOwner(candidate(CODEX_MODEL_SELECTION, "repeated-native-id-two")),
    ];
    for (const threadId of threadIds) {
      const { thread } = yield* projections.getThreadRecords(threadId, []);
      yield* sink.write({
        events: [
          {
            id: EventId.make(`${threadId}:completed-in-t3`),
            type: "provider-turn.updated",
            threadId,
            occurredAt: now,
            payload: {
              id: ProviderTurnId.make(`${threadId}:t3-turn`),
              providerThreadId: thread.activeProviderThreadId!,
              nodeId: NodeId.make(`${threadId}:root`),
              runAttemptId: null,
              nativeTurnRef: { driver, nativeId: "native-t3-turn", strength: "strong" },
              ordinal: 1,
              status: "completed",
              startedAt: now,
              completedAt: now,
            },
          },
        ],
      });
    }
    const sync = yield* nativeHistorySync({
      driver,
      readMessagesAfterTurn: ({ providerThread }) =>
        Effect.succeed(
          (["user", "assistant"] as const).map((role) => ({
            id: MessageId.make(`native-outside:${role}`),
            nativeTurnId: "native-outside-turn",
            role,
            text: `${role} in ${providerThread.appThreadId}`,
            createdAt: now,
          })),
        ),
    });
    const outside = (threadId: ThreadId) =>
      projections
        .getThreadRecords(threadId, ["messages"])
        .pipe(
          Effect.map(({ messages }) =>
            messages.map((message) => message.text).filter((text) => text.includes(" in ")),
          ),
        );
    for (const threadId of threadIds) expect(yield* sync(threadId)).toBe(2);
    for (const threadId of threadIds) {
      expect(yield* outside(threadId)).toEqual([`user in ${threadId}`, `assistant in ${threadId}`]);
      expect(yield* sync(threadId)).toBe(0);
    }
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("appends an exchange made outside T3 once, after the run that was last when read", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sink = yield* EventSink.EventSinkV2;
    const threadId = yield* seedOwner(candidate(CODEX_MODEL_SELECTION, "continued-outside"));
    const { thread } = yield* projections.getThreadRecords(threadId, []);
    const driver = ProviderDriverKind.make("codex");
    // Items of a run sort by that run, and run-less ones ahead of every run.
    const ran = (
      ordinal: number,
      texts: ReadonlyArray<string>,
      status: "running" | "completed" | "rolled_back" = "completed",
    ) => {
      const runId = RunId.make(`${threadId}:run:${ordinal}`);
      return [
        {
          id: EventId.make(`${runId}:${status}`),
          type: "run.updated" as const,
          threadId,
          occurredAt: now,
          payload: {
            id: runId,
            threadId,
            ordinal,
            providerInstanceId: thread.providerInstanceId,
            modelSelection: thread.modelSelection,
            providerThreadId: null,
            userMessageId: MessageId.make(`${runId}:prompt`),
            rootNodeId: null,
            activeAttemptId: null,
            status,
            requestedAt: now,
            startedAt: now,
            completedAt: now,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
        ...texts.flatMap((text, index) =>
          ImportedHistory.importedMessageEvents({
            prefix: `local:${ordinal}`,
            threadId,
            index,
            messageId: MessageId.make(`${runId}:${index}`),
            message: { role: index === 1 ? "assistant" : "user", text, createdAt: timestamp },
          }).map((event) =>
            event.type === "turn-item.updated"
              ? { ...event, payload: { ...event.payload, runId } }
              : event,
          ),
        ),
      ];
    };
    const turn = (ordinal: number) => ({
      id: EventId.make(`completed-in-t3:${ordinal}`),
      type: "provider-turn.updated" as const,
      threadId,
      occurredAt: now,
      payload: {
        id: ProviderTurnId.make(`t3-turn:${ordinal}`),
        providerThreadId: thread.activeProviderThreadId!,
        nodeId: NodeId.make(`root:${ordinal}`),
        runAttemptId: null,
        nativeTurnRef: {
          driver,
          nativeId: `native-t3-turn:${ordinal}`,
          strength: "strong" as const,
        },
        ordinal,
        status: "completed" as const,
        startedAt: now,
        completedAt: now,
      },
    });
    // An imported thread's forks inherit its run-less prefix, which must not let later ones in.
    yield* sink.write({
      events: [
        {
          id: EventId.make(`${threadId}:imported`),
          type: "thread.metadata-updated",
          threadId,
          providerInstanceId: thread.providerInstanceId,
          occurredAt: now,
          payload: { ...thread, historyOrigin: "v1_import" },
        },
        ...ImportedHistory.importedMessageEvents({
          prefix: "imported",
          threadId,
          index: 0,
          message: { role: "user", text: "Imported", createdAt: timestamp },
        }),
        ...ran(1, ["Again", "T3 reply"]),
        turn(1),
      ],
    });
    const reads: Array<Deferred.Deferred<void>> = [
      yield* Deferred.make<void>(),
      yield* Deferred.make<void>(),
      yield* Deferred.make<void>(),
    ];
    const release = yield* Deferred.make<void>();
    let read = 0;
    const adapter = {
      driver,
      readMessagesAfterTurn: () =>
        Deferred.succeed(reads[read++]!, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.as(
            // By the time a slow read answers, it can hold the turn of a run T3 started meanwhile.
            (["native-outside-turn", "native-t3-turn:2"] as const).flatMap((nativeTurnId) =>
              (["user", "assistant"] as const).map((role) => ({
                id: MessageId.make(`${nativeTurnId}:${role}`),
                nativeTurnId,
                role,
                text: role === "user" ? "Again" : "Outside reply",
                createdAt: now,
              })),
            ),
          ),
        ),
    } as Partial<ProviderAdapter.ProviderAdapter["Service"]>;
    const sync = yield* nativeHistorySync(adapter);
    // A fork cut at the run before the outside exchange never received it.
    const forkId = ThreadId.make(`${threadId}:fork`);
    yield* sink.write({
      events: [
        {
          id: EventId.make(`${forkId}:created`),
          type: "thread.created",
          threadId: forkId,
          occurredAt: now,
          payload: {
            ...thread,
            id: forkId,
            activeProviderThreadId: null,
            forkedFrom: { type: "run", threadId, runId: RunId.make(`${threadId}:run:1`) },
          },
        },
      ],
    });
    const texts = (id: ThreadId) =>
      projections
        .getTimelinePage(id, { view: "messages", limit: 10 })
        .pipe(
          Effect.map((page) =>
            page.items.flatMap(({ item }) => ("text" in item && item.text ? [item.text] : [])),
          ),
        );
    // A send does not wait for the read, so its run is under way when the read answers. A second
    // visit meanwhile starts no second read.
    const once = sync(threadId);
    const slow = yield* Effect.all([once, once], { concurrency: 2 }).pipe(Effect.forkChild);
    yield* Deferred.await(reads[0]!);
    yield* sink.write({ events: [...ran(2, ["Back in T3"], "running"), turn(2)] });
    yield* Deferred.succeed(release, undefined);
    expect([...(yield* Fiber.join(slow))].sort()).toEqual([0, 2]);
    yield* sink.write({ events: ran(2, []) });
    expect(yield* once).toBe(0);
    expect(read).toBe(2);
    expect(yield* texts(threadId)).toEqual([
      "Imported",
      "Again",
      "T3 reply",
      "Again",
      "Outside reply",
      "Back in T3",
    ]);
    expect(yield* texts(forkId)).toEqual(["Imported", "Again", "T3 reply"]);
    // A rewind to the first run hands the exchanges after it to a run it rolls back.
    const page = yield* projections.getTimelinePage(threadId, { view: "messages", limit: 10 });
    yield* sink.write({
      events: [
        ...ran(2, [], "rolled_back"),
        ...page.items.flatMap(({ item }) =>
          item.runId === null && item.ordinal > 1
            ? [
                {
                  id: EventId.make(`rewound:${item.id}`),
                  type: "turn-item.updated" as const,
                  threadId,
                  occurredAt: now,
                  payload: { ...item, runId: RunId.make(`${threadId}:run:2`) },
                },
              ]
            : [],
        ),
      ],
    });
    expect(yield* texts(threadId)).toEqual(["Imported", "Again", "T3 reply"]);
    expect(yield* texts(forkId)).toEqual(["Imported", "Again", "T3 reply"]);
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect(
  "copies native session history into the imported thread once, retrying a failed read",
  () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const source = candidate(CODEX_MODEL_SELECTION, "native-history");
      const threadId = yield* seedOwner(source);
      const resolved: Array<ProviderInstanceId> = [];
      const opened: Array<ProviderAdapter.ProviderAdapterOpenSessionInput> = [];
      let closed = false;
      let failRead = true;
      const replayed = (role: "user" | "assistant", text: string) => ({
        createdBy: role === "user" ? ("user" as const) : ("agent" as const),
        creationSource: "provider" as const,
        id: MessageId.make(`replayed:${text}`),
        threadId,
        runId: null,
        nodeId: null,
        role,
        text,
        attachments: [],
        streaming: false,
        createdAt: now,
        updatedAt: now,
      });
      const adapter = makeSnapshotAdapter((input) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            opened.push(input);
            return makeSnapshotRuntime(input, ({ providerThread }) =>
              failRead
                ? Effect.fail(
                    new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                      driver: providerThread.driver,
                      providerThreadId: providerThread.id,
                    }),
                  )
                : Effect.succeed({
                    providerThread,
                    providerTurns: [],
                    runtimeRequests: [],
                    reasoningMessageIds: [MessageId.make("replayed:Check the build log")],
                    messages: [
                      replayed("user", "Fix the build"),
                      replayed("assistant", "Check the build log"),
                      replayed("assistant", "Fixed it"),
                      replayed("assistant", " "),
                    ],
                  }),
            );
          }),
          () =>
            Effect.sync(() => {
              closed = true;
            }),
        ),
      );
      const importer = yield* makeImporter([], Effect.void, (instanceId) =>
        Effect.sync(() => {
          resolved.push(instanceId);
          return adapter;
        }),
      );

      const importHistory = importer.importNativeHistory({
        threadId,
        workspaceRoot: "/workspace/project",
      });

      expect((yield* Effect.flip(importHistory))._tag).toBe(
        "ProviderAdapterReadThreadSnapshotError",
      );
      expect(closed).toBe(true);
      expect(
        (yield* projections.getThreadRecords(threadId, [])).thread.historyOrigin,
      ).toBeUndefined();

      failRead = false;
      expect(yield* importHistory).toBe(3);
      expect(resolved).toEqual([
        CODEX_MODEL_SELECTION.instanceId,
        CODEX_MODEL_SELECTION.instanceId,
      ]);
      expect(opened[1]).toMatchObject({
        threadId,
        initialNativeThreadId: source.source.providerSessionId,
        runtimePolicy: { cwd: "/workspace/project" },
      });
      // Forks keep run-less history only for this origin.
      expect((yield* projections.getThreadRecords(threadId, [])).thread.historyOrigin).toBe(
        "v1_import",
      );
      expect(yield* importHistory).toBe(0);
      expect(opened).toHaveLength(2);
      const page = yield* projections.getTimelinePage(threadId, { view: "activity", limit: 10 });
      expect(
        page.items.map(({ item }) => [
          item.type,
          item.runId,
          "text" in item ? item.text : undefined,
        ]),
      ).toEqual([
        ["user_message", null, "Fix the build"],
        ["reasoning", null, "Check the build log"],
        ["assistant_message", null, "Fixed it"],
      ]);
    }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("releases the ACP import lock when a native session never answers", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const coordinator = yield* AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator;
    const threadId = yield* seedOwner(candidate(CODEX_MODEL_SELECTION, "native-history-hang"));
    const opened = yield* Deferred.make<void>();
    let closed = false;
    // An agent that only resumes sessions and never answers its first session/resume.
    const adapter = makeSnapshotAdapter((input) =>
      Effect.suspend(() => {
        if (!closed) {
          return Effect.addFinalizer(() =>
            Effect.sync(() => {
              closed = true;
            }),
          ).pipe(Effect.andThen(Deferred.succeed(opened, undefined)), Effect.andThen(Effect.never));
        }
        return Effect.succeed(
          makeSnapshotRuntime(input, ({ providerThread }) =>
            Effect.succeed({
              providerThread,
              providerTurns: [],
              runtimeRequests: [],
              messages: [
                {
                  createdBy: "user",
                  creationSource: "provider",
                  id: MessageId.make("replayed:hang"),
                  threadId,
                  runId: null,
                  nodeId: null,
                  role: "user",
                  text: "Fix the build",
                  attachments: [],
                  streaming: false,
                  createdAt: now,
                  updatedAt: now,
                },
              ],
            }),
          ),
        );
      }),
    );
    const importer = yield* makeImporter([], Effect.void, () => Effect.succeed(adapter));
    const importHistory = coordinator.withSessionMutation(
      importer.importNativeHistory({ threadId, workspaceRoot: "/workspace/project" }),
    );

    const importing = yield* importHistory.pipe(Effect.flip, Effect.forkChild);
    yield* Deferred.await(opened);
    // Any other ACP import or delete waits for the same lock.
    const next = yield* coordinator
      .withSessionMutation(Effect.succeed("next"))
      .pipe(Effect.forkChild);
    yield* TestClock.adjust("2 minutes");

    expect((yield* Fiber.join(importing))._tag).toBe("TimeoutError");
    expect(closed).toBe(true);
    expect(yield* Fiber.join(next)).toBe("next");
    expect(
      (yield* projections.getThreadRecords(threadId, [])).thread.historyOrigin,
    ).toBeUndefined();
    expect(yield* importHistory).toBe(1);
    expect((yield* projections.getThreadRecords(threadId, [])).thread.historyOrigin).toBe(
      "v1_import",
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.merge(persistence, AcpRegistryRuntimeCoordinator.layer)),
  ),
);

/**
 * Runs a thread command that read the thread before the history load ended and
 * writes once the importer is about to commit, as an unserialized write would.
 */
const importDuringCommand = Effect.fn(function* (
  name: string,
  command: (thread: OrchestrationV2AppThread) => ReadonlyArray<OrchestrationV2DomainEvent>,
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sink = yield* EventSink.EventSinkV2;
  const threadId = yield* seedOwner(candidate(CODEX_MODEL_SELECTION, name));
  const lock = yield* ThreadCommandExecutor.make;
  const loaded = yield* Deferred.make<void>();
  const importerCommitting = yield* Deferred.make<void>();
  const commandWritten = yield* Deferred.make<void>();
  const committing = Deferred.succeed(importerCommitting, undefined);
  const adapter = makeSnapshotAdapter((input) =>
    Effect.succeed(
      makeSnapshotRuntime(input, ({ providerThread }) =>
        Deferred.await(loaded).pipe(
          Effect.as({
            providerThread,
            providerTurns: [],
            runtimeRequests: [],
            messages: [
              {
                createdBy: "user" as const,
                creationSource: "provider" as const,
                id: MessageId.make(`replayed:${name}`),
                threadId,
                runId: null,
                nodeId: null,
                role: "user" as const,
                text: "Fix the build",
                attachments: [],
                streaming: false,
                createdAt: now,
                updatedAt: now,
              },
            ],
          }),
        ),
      ),
    ),
  );
  const importer = yield* makeImporter(
    [],
    committing.pipe(Effect.andThen(Deferred.await(commandWritten))),
    () => Effect.succeed(adapter),
    {
      ...lock,
      withLock: (key, effect) => committing.pipe(Effect.andThen(lock.withLock(key, effect))),
    },
  );
  const commanding = yield* Effect.forkScoped(
    lock.withLock(
      threadId,
      Effect.gen(function* () {
        const { thread } = yield* projections.getThreadRecords(threadId, []);
        yield* Deferred.succeed(loaded, undefined);
        yield* Deferred.await(importerCommitting);
        yield* sink.write({ events: command(thread) });
        yield* Deferred.succeed(commandWritten, undefined);
      }),
    ),
  );
  const imported = yield* importer.importNativeHistory({
    threadId,
    workspaceRoot: "/workspace/project",
  });
  yield* Fiber.join(commanding);
  const records = yield* projections.getThreadRecords(threadId, ["runs"]);
  const page = yield* projections.getTimelinePage(threadId, { view: "messages", limit: 10 });
  return { imported, thread: records.thread, runs: records.runs, items: page.items };
});

it.effect("skips the native history when a run starts while it loads", () =>
  Effect.gen(function* () {
    const result = yield* importDuringCommand("run-during-load", (thread) => [
      {
        id: EventId.make(`${thread.id}:run`),
        type: "run.updated",
        threadId: thread.id,
        occurredAt: now,
        payload: {
          id: RunId.make(`${thread.id}:run`),
          threadId: thread.id,
          ordinal: 1,
          providerInstanceId: thread.providerInstanceId,
          modelSelection: thread.modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make(`${thread.id}:prompt`),
          rootNodeId: null,
          activeAttemptId: null,
          status: "queued",
          requestedAt: now,
          startedAt: null,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      },
    ]);
    expect(result.imported).toBe(0);
    expect(result.runs).toHaveLength(1);
    expect(result.thread.historyOrigin).toBeUndefined();
    expect(result.items).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("skips the native history when the thread is deleted while it loads", () =>
  Effect.gen(function* () {
    const result = yield* importDuringCommand("deleted-during-load", (thread) => [
      {
        id: EventId.make(`${thread.id}:deleted`),
        type: "thread.deleted",
        threadId: thread.id,
        occurredAt: now,
        payload: { ...thread, deletedAt: now, updatedAt: now },
      },
    ]);
    expect(result.imported).toBe(0);
    expect(result.thread.deletedAt).toEqual(now);
    expect(result.thread.historyOrigin).toBeUndefined();
    expect(result.items).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("imports under a policy ceiling in the project's default, kept under the ceiling", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const source = candidate(CODEX_MODEL_SELECTION, "ceiling");
    const threadId = importId(source);
    const importer = yield* makeImporter(
      [source],
      Effect.void,
      undefined,
      undefined,
      ServerSettings.layerTest(
        { defaultRuntimeMode: "full-access" },
        {
          organization: "Example Corp",
          lockedSettings: [],
          limits: { maxRuntimeMode: "auto-accept-edits" },
        },
      ),
    );
    expect(yield* importer.run).toEqual({ importedCount: 1, skippedCount: 0 });
    expect((yield* projections.getThread(threadId)).runtimeMode).toBe("auto-accept-edits");
    expect((yield* runtimeOf(threadId))?.runtimeMode).toBe("auto-accept-edits");
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);
