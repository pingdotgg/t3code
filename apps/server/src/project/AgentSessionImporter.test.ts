import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";
import { expect, it } from "@effect/vitest";
import type { AgentSessionSource } from "@t3tools/contracts/agentSessions";
import type { ApplicationStoredEvent } from "@t3tools/contracts/applicationEvent";
import {
  CommandId,
  EventId,
  ProjectId,
  MessageId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerSettingsError } from "@t3tools/contracts/settings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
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
import { resolveAntigravityInstanceDirectories } from "../provider/antigravityAuthSupport.ts";
import { importAntigravitySessionState } from "../provider/acp/AntigravitySessionImport.ts";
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
  options: {
    readonly workspaceRoot?: string;
    readonly realScanner?: boolean;
    readonly seedProject?: boolean;
    readonly baseDir?: string;
    readonly runtimes?: ProviderSessionRuntime.ProviderSessionRuntimeRepository["Service"];
  } = {},
) {
  const workspaceRoot = options.workspaceRoot ?? "/workspace/project";
  const sql = yield* SqlClient.SqlClient;
  const events = yield* EventStore.EventStoreV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const published: Array<ApplicationStoredEvent> = [];
  const layerDatabase = Layer.succeed(SqlClient.SqlClient, sql);
  const layerNode = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const layerWorkspacePaths = WorkspacePaths.layer.pipe(Layer.provide(NodeServices.layer));
  const configuredLayer = ServerConfig.layerTest(
    workspaceRoot,
    options.baseDir ?? { prefix: "t3-agent-importer-" },
  ).pipe(Layer.provide(layerNode));
  const layerProjectStore = ProjectStore.layer.pipe(Layer.provide(layerDatabase));
  const layerSeedProject =
    options.seedProject === false
      ? Layer.empty
      : Layer.effectDiscard(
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
                workspaceRoot,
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
        configuredLayer,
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
  const projects = Context.get(
    yield* Layer.build(layerProjectService),
    ProjectService.ProjectService,
  );
  const scanner = options.realScanner
    ? Context.get(
        yield* Layer.build(
          AgentSessionScanner.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                settings,
                configuredLayer,
                layerProjectStore,
                Layer.succeed(
                  ProviderSessionRuntime.ProviderSessionRuntimeRepository,
                  yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository,
                ),
                NodeServices.layer,
              ),
            ),
          ),
        ),
        AgentSessionScanner.AgentSessionScanner,
      )
    : AgentSessionScanner.AgentSessionScanner.of({
        scan: Effect.die("unused in AgentSessionImporter tests"),
        recentThreads: () => Stream.fromIterable(candidates),
      });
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
          configuredLayer,
          Layer.succeed(ProjectService.ProjectService, projects),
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
            options.runtimes ?? (yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository),
          ),
          Layer.succeed(AgentSessionScanner.AgentSessionScanner, scanner),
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
    scan: scanner.scan,
    projects,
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
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(persistence, NodeServices.layer, NodeCrypto.layerDigest)),
    ),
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
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(persistence, NodeServices.layer, NodeCrypto.layerDigest)),
    ),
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
      { _tag: "Skipped", reason: "limit" },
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
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(persistence, NodeServices.layer, NodeCrypto.layerDigest)),
  ),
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
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(persistence, NodeServices.layer, NodeCrypto.layerDigest)),
  ),
);

it.effect("re-import refresh holds the thread lock through its runtime writes", () =>
  Effect.gen(function* () {
    const first = candidate(
      CLAUDE_MODEL_SELECTION,
      "7a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5e",
      "claudeAgent",
    );
    yield* (yield* makeImporter([first])).run;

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

    // Dispatch creates runs under this same lock, so the no-runs decision,
    // the native-state refresh between these writes, and the writes
    // themselves must all happen inside one lock acquisition.
    const lock = yield* ThreadCommandExecutor.make;
    let held = false;
    let acquisitions = 0;
    const writes: Array<readonly [string, boolean]> = [];
    const ambientRuntimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
    const importer = yield* makeImporter(
      [continued],
      Effect.void,
      undefined,
      {
        ...lock,
        withLock: (key, effect) =>
          Effect.sync(() => {
            acquisitions += 1;
            held = true;
          }).pipe(
            Effect.andThen(lock.withLock(key, effect)),
            Effect.ensuring(
              Effect.sync(() => {
                held = false;
              }),
            ),
          ),
      },
      undefined,
      {
        runtimes: {
          ...ambientRuntimes,
          upsert: (runtime) =>
            Effect.sync(() => writes.push(["upsert", held] as const)).pipe(
              Effect.andThen(ambientRuntimes.upsert(runtime)),
            ),
          recordImportedTranscript: (input) =>
            Effect.sync(() => writes.push(["recordImportedTranscript", held] as const)).pipe(
              Effect.andThen(ambientRuntimes.recordImportedTranscript(input)),
            ),
        },
      },
    );

    expect(yield* importer.run).toMatchObject({ skippedCount: 0 });
    expect(acquisitions).toBe(1);
    expect(writes).toEqual([
      ["upsert", true],
      ["recordImportedTranscript", true],
    ]);
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(persistence, NodeServices.layer, NodeCrypto.layerDigest)),
  ),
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
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(persistence, NodeServices.layer, NodeCrypto.layerDigest)),
  ),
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
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(persistence, NodeServices.layer, NodeCrypto.layerDigest)),
  ),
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
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(persistence, NodeServices.layer, NodeCrypto.layerDigest)),
    ),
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
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(persistence, NodeServices.layer, NodeCrypto.layerDigest)),
  ),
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
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(persistence, NodeServices.layer, NodeCrypto.layerDigest)),
  ),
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
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(persistence, NodeServices.layer, NodeCrypto.layerDigest)),
  ),
);

it.effect(
  "imports Antigravity App, IDE, and CLI sessions end to end and dedupes a second import",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const events = yield* EventStore.EventStoreV2;
      const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
      const nowMs = Date.parse("2026-08-24T12:00:00.000Z");
      yield* TestClock.setTime(nowMs);
      const temporaryHomeDir = yield* fs.makeTempDirectoryScoped({
        prefix: "t3code-antigravity-e2e-",
      });
      const homeDir = yield* fs.realPath(temporaryHomeDir);
      const workspace = path.join(homeDir, "my project");
      const geminiHome = path.join(homeDir, ".gemini");
      const serverBaseDir = path.join(homeDir, "server");
      const stateDir = path.join(serverBaseDir, "userdata");
      yield* fs.makeDirectory(workspace, { recursive: true });
      const workspaceUri = NodeURL.pathToFileURL(workspace).href;

      const record = (fields: Record<string, unknown>) => JSON.stringify(fields);
      const transcript = (prompt: string, reply: string, model?: string) =>
        [
          record({
            step_index: 0,
            source: "USER_EXPLICIT",
            type: "USER_INPUT",
            status: "DONE",
            created_at: "2026-08-24T11:00:00.000Z",
            content: `<system>meta</system>\n<USER_REQUEST>\n${prompt}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>ignored</ADDITIONAL_METADATA>`,
          }),
          record({
            step_index: 1,
            source: "MODEL",
            type: "TOOL_CALL",
            status: "DONE",
            created_at: "2026-08-24T11:00:30.000Z",
            content: "read_file src/index.ts",
            tool_calls: [{ name: "read_file" }],
          }),
          record({
            step_index: 2,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-08-24T11:00:45.000Z",
            content: "",
            thinking: "thinking only",
            ...(model === undefined ? {} : { model }),
          }),
          record({
            step_index: 3,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-08-24T11:01:00.000Z",
            content: reply,
          }),
        ].join("\n") + "\n";
      const writeFile = (filePath: string, contents: string, mtimeMs: number) =>
        Effect.gen(function* () {
          yield* fs.makeDirectory(path.dirname(filePath), { recursive: true });
          yield* fs.writeFileString(filePath, contents);
          yield* fs.utimes(filePath, mtimeMs / 1000, mtimeMs / 1000);
        });
      const writeTranscript = (
        store: string,
        conversationId: string,
        fileName: string,
        contents: string,
        mtimeMs: number,
      ) =>
        writeFile(
          path.join(
            geminiHome,
            store,
            "brain",
            conversationId,
            ".system_generated",
            "logs",
            fileName,
          ),
          contents,
          mtimeMs,
        );
      const writeSummaries = (
        store: string,
        rows: ReadonlyArray<readonly [string, string, string, string | null]>,
      ) =>
        Effect.gen(function* () {
          const storeDir = path.join(geminiHome, store);
          yield* fs.makeDirectory(storeDir, { recursive: true });
          yield* Effect.sync(() => {
            const db = new NodeSqlite.DatabaseSync(
              path.join(storeDir, "conversation_summaries.db"),
            );
            try {
              db.exec(
                "CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, workspace_uris TEXT, parent_conversation_id TEXT)",
              );
              const insert = db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)");
              for (const row of rows) insert.run(...row);
            } finally {
              db.close();
            }
          });
        });

      const openSessionDatabase = (store: string, conversationId: string, value: string) =>
        Effect.gen(function* () {
          const storeDir = path.join(geminiHome, store);
          yield* fs.makeDirectory(path.join(storeDir, "conversations"), { recursive: true });
          const databasePath = path.join(storeDir, "conversations", `${conversationId}.db`);
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              const connection = new NodeSqlite.DatabaseSync(databasePath);
              connection.exec("PRAGMA journal_mode = WAL");
              connection.exec("CREATE TABLE native_state (value TEXT NOT NULL)");
              connection.prepare("INSERT INTO native_state VALUES (?)").run(value);
              return connection;
            }),
            (connection) => Effect.sync(() => connection.close()),
          );
          return databasePath;
        });

      const appId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      const appCliId = "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA";
      const ideId = "55555555-5555-4555-8555-555555555555";
      const cliId = "66666666-6666-4666-8666-666666666666";
      yield* writeSummaries("antigravity", [
        [appId, "App chat", JSON.stringify([workspaceUri]), null],
        ["22222222-2222-4222-8222-222222222222", "Subagent", JSON.stringify([workspaceUri]), appId],
        ["33333333-3333-4333-8333-333333333333", "Malformed", "not-json", null],
        [
          "44444444-4444-4444-8444-444444444444",
          "Missing transcript",
          JSON.stringify([workspaceUri]),
          null,
        ],
        // Simulated macOS/Windows workspaces do not exist on this Linux host, so
        // the scan must drop them instead of offering or importing them here.
        [
          "77777777-7777-4777-8777-777777777777",
          "Mac chat",
          JSON.stringify(["file:///Users/example/my%20project"]),
          null,
        ],
        [
          "88888888-8888-4888-8888-888888888888",
          "Windows chat",
          JSON.stringify(["file:///C:/Users/example/my%20project"]),
          null,
        ],
      ]);
      yield* writeSummaries("antigravity-ide", [
        [ideId, "IDE chat", JSON.stringify([workspaceUri]), null],
      ]);
      // An empty transcript_full.jsonl must not shadow the compact transcript.
      yield* writeTranscript("antigravity", appId, "transcript_full.jsonl", "", nowMs - 2_900);
      yield* writeTranscript(
        "antigravity",
        appId,
        "transcript.jsonl",
        transcript("App prompt", "App reply", "gemini-3.8-flash-high") +
          record({
            step_index: 4,
            source: "USER_EXPLICIT",
            type: "USER_INPUT",
            status: "DONE",
            created_at: "2026-08-24T11:02:00.000Z",
            content: "<USER_REQUEST>App follow-up</USER_REQUEST>",
          }) +
          "\n" +
          record({
            step_index: 5,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-08-24T11:03:00.000Z",
            content: "App follow-up reply",
            model: "gemini-3.8-flash-high",
          }) +
          "\n",
        nowMs - 3_000,
      );
      yield* writeTranscript(
        "antigravity",
        "22222222-2222-4222-8222-222222222222",
        "transcript.jsonl",
        transcript("Subagent prompt", "Subagent reply"),
        nowMs - 2_500,
      );
      yield* writeTranscript(
        "antigravity",
        "77777777-7777-4777-8777-777777777777",
        "transcript.jsonl",
        transcript("Mac prompt", "Mac reply"),
        nowMs - 2_400,
      );
      yield* writeTranscript(
        "antigravity",
        "88888888-8888-4888-8888-888888888888",
        "transcript.jsonl",
        transcript("Windows prompt", "Windows reply"),
        nowMs - 2_300,
      );
      yield* writeTranscript(
        "antigravity-ide",
        ideId,
        "transcript.jsonl",
        transcript("IDE prompt", "IDE reply"),
        nowMs - 2_000,
      );
      // The same conversation cloned into the CLI store must not import twice.
      yield* writeTranscript(
        "antigravity-cli",
        appCliId,
        "transcript.jsonl",
        transcript("App prompt clone", "App reply clone", "gemini-3.8-flash-high"),
        nowMs - 2_500,
      );
      yield* writeTranscript(
        "antigravity-cli",
        cliId,
        "transcript.jsonl",
        transcript("CLI compact prompt", "CLI compact reply"),
        nowMs - 1_000,
      );
      yield* writeTranscript(
        "antigravity-cli",
        cliId,
        "transcript_full.jsonl",
        transcript("CLI full prompt", "CLI full reply", "gemini-3.8-flash"),
        nowMs - 500,
      );
      const appNativeDatabasePath = yield* openSessionDatabase(
        "antigravity",
        appId,
        "native app state",
      );
      yield* openSessionDatabase("antigravity-ide", ideId, "ide state");
      expect(yield* fs.exists(`${appNativeDatabasePath}-wal`)).toBe(true);
      const appBrainNote = path.join(
        geminiHome,
        "antigravity",
        "brain",
        appId,
        "notes",
        "native.txt",
      );
      yield* fs.makeDirectory(path.dirname(appBrainNote), { recursive: true });
      yield* fs.writeFileString(appBrainNote, "copied brain file");
      const outsideBrainFile = path.join(homeDir, "outside-brain-file.txt");
      yield* fs.writeFileString(outsideBrainFile, "must not be copied");
      const ideBrainLink = path.join(
        geminiHome,
        "antigravity-ide",
        "brain",
        ideId,
        "linked-file.txt",
      );
      yield* fs.symlink(outsideBrainFile, ideBrainLink);
      yield* writeFile(
        path.join(geminiHome, "antigravity-cli", "history.jsonl"),
        [
          record({ conversationId: cliId, workspace: workspaceUri, display: "CLI chat" }),
          record({ conversationId: cliId, workspace, display: "CLI chat duplicate" }),
          record({ conversationId: appCliId, workspace, display: "App chat clone" }),
          "not-json",
        ].join("\n") + "\n",
        nowMs,
      );

      const emptyHome = (name: string) => path.join(homeDir, name);
      const importer = yield* makeImporter(
        [],
        Effect.void,
        undefined,
        undefined,
        ServerSettings.layerTest({
          providerInstances: {
            [ProviderInstanceId.make("claudeAgent")]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              config: { homePath: emptyHome("claude-home") },
            },
            [ProviderInstanceId.make("codex")]: {
              driver: ProviderDriverKind.make("codex"),
              config: { homePath: emptyHome("codex-home") },
            },
            [ProviderInstanceId.make("pi")]: {
              driver: ProviderDriverKind.make("pi"),
              enabled: true,
              environment: [
                { name: "PI_CODING_AGENT_DIR", value: emptyHome("pi-agent"), sensitive: false },
                { name: "PI_CODING_AGENT_SESSION_DIR", value: "", sensitive: false },
              ],
              config: {},
            },
            [ProviderInstanceId.make("antigravity")]: {
              driver: ProviderDriverKind.make("antigravity"),
              enabled: true,
              environment: [{ name: "GEMINI_HOME", value: geminiHome, sensitive: false }],
              config: {},
            },
          },
        }),
        {
          workspaceRoot: workspace,
          realScanner: true,
          seedProject: false,
          baseDir: serverBaseDir,
        },
      );

      // The Welcome flow: scan first, create the chosen project, then import.
      expect((yield* importer.scan).candidates).toEqual([
        {
          path: workspace,
          title: "my project",
          sources: ["antigravity"],
          threadCount: 3,
          lastActiveAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - 500)),
          alreadyImported: false,
          git: null,
        },
      ]);
      const project = yield* importer.projects.create({
        commandId: CommandId.make("create:antigravity-import"),
        projectId,
        title: "my project",
        workspaceRoot: workspace,
      });
      expect(project).toMatchObject({
        id: projectId,
        title: "my project",
        workspaceRoot: workspace,
      });

      expect(yield* importer.run).toEqual({ importedCount: 3, skippedCount: 0 });

      const expected = [
        {
          conversationId: appId,
          nativeConversationId: appCliId,
          title: "App chat clone",
          model: "gemini-3.8-flash-high",
          store: "antigravity-cli",
          messages: ["App prompt clone", "App reply clone"],
        },
        {
          conversationId: ideId,
          title: "IDE chat",
          model: "antigravity-default",
          store: "antigravity-ide",
          messages: ["IDE prompt", "IDE reply"],
        },
        {
          conversationId: cliId,
          title: "CLI chat",
          model: "gemini-3.8-flash",
          store: "antigravity-cli",
          messages: ["CLI full prompt", "CLI full reply"],
        },
      ];
      const eventCounts = new Map<string, number>();
      for (const entry of expected) {
        const threadId = ThreadId.make(`import:antigravity:${entry.conversationId}`);
        const records = yield* projections.getThreadRecords(threadId, [
          "messages",
          "providerThreads",
        ]);
        expect(records.thread).toMatchObject({
          projectId,
          title: entry.title,
          providerInstanceId: ProviderInstanceId.make("antigravity"),
          modelSelection: {
            instanceId: ProviderInstanceId.make("antigravity"),
            model: entry.model,
          },
          historyOrigin: "v1_import",
          worktreePath: null,
        });
        expect(records.messages.map((message) => message.text)).toEqual(entry.messages);
        expect(records.providerThreads).toHaveLength(1);
        expect(records.providerThreads[0]).toMatchObject({
          driver: ProviderDriverKind.make("antigravity"),
          nativeThreadRef: {
            nativeId: entry.nativeConversationId ?? entry.conversationId,
            strength: "strong",
          },
          status: "not_loaded",
        });
        const runtime = yield* runtimeOf(threadId);
        if (runtime === undefined) throw new Error("missing imported runtime");
        expect(runtime).toMatchObject({
          providerInstanceId: ProviderInstanceId.make("antigravity"),
          resumeCursor: { threadId: entry.nativeConversationId ?? entry.conversationId },
          runtimePayload: { cwd: workspace },
        });
        const importedTranscripts = (
          runtime.runtimePayload as { importedTranscripts?: ReadonlyArray<{ filePath: string }> }
        ).importedTranscripts;
        if (entry.conversationId === cliId) {
          // No native database yet: history imports, but the transcript
          // stays unrecorded so a later pass retries the native copy.
          expect(importedTranscripts).toBeUndefined();
        } else {
          // The IDE copy is refused deterministically (symlinked brain
          // entry), so it records as history-only instead of retrying.
          expect(importedTranscripts).toHaveLength(1);
          expect(importedTranscripts?.[0]?.filePath).toContain(
            path.join(
              geminiHome,
              entry.store,
              "brain",
              entry.nativeConversationId ?? entry.conversationId,
            ),
          );
        }
        eventCounts.set(
          threadId,
          (yield* events.read({ threadId }).pipe(Stream.runCollect)).length,
        );
      }
      expect(yield* runtimes.list()).toHaveLength(3);

      const antigravityDirectories = yield* resolveAntigravityInstanceDirectories(
        stateDir,
        ProviderInstanceId.make("antigravity"),
      );
      const nativeDatabase = path.join(
        antigravityDirectories.profile,
        "antigravity-acp",
        "conversations",
        `${appCliId}.db`,
      );
      expect(
        yield* Effect.sync(() => {
          const copied = new NodeSqlite.DatabaseSync(nativeDatabase, { readOnly: true });
          try {
            return copied.prepare("SELECT value FROM native_state").get() as { value: string };
          } finally {
            copied.close();
          }
        }),
      ).toEqual({ value: "native app state" });
      expect(
        yield* fs.readFileString(
          path.join(
            antigravityDirectories.profile,
            "antigravity-acp",
            "brain",
            appCliId,
            "notes",
            "native.txt",
          ),
        ),
      ).toBe("copied brain file");
      const ideDatabase = path.join(
        antigravityDirectories.profile,
        "antigravity-acp",
        "conversations",
        `${ideId}.db`,
      );
      expect(yield* fs.exists(ideDatabase)).toBe(false);
      expect(
        yield* fs.exists(
          path.join(
            antigravityDirectories.profile,
            "antigravity-acp",
            "conversations",
            `${cliId}.db`,
          ),
        ),
      ).toBe(false);
      const symlinkRejected = yield* importAntigravitySessionState({
        stateDir,
        providerInstanceId: ProviderInstanceId.make("antigravity"),
        conversationId: ideId,
        sourceFilePath: path.join(
          geminiHome,
          "antigravity-ide",
          "brain",
          ideId,
          ".system_generated",
          "logs",
          "transcript.jsonl",
        ),
      }).pipe(Effect.isFailure);
      expect(symlinkRejected).toBe(true);
      const traversalRejected = yield* importAntigravitySessionState({
        stateDir,
        providerInstanceId: ProviderInstanceId.make("antigravity"),
        conversationId: "../outside",
        sourceFilePath: path.join(
          geminiHome,
          "antigravity",
          "brain",
          "../outside",
          "transcript.jsonl",
        ),
      }).pipe(Effect.isFailure);
      expect(traversalRejected).toBe(true);

      // A second import of the same stores creates nothing new.
      yield* Effect.sync(() => {
        const newer = new NodeSqlite.DatabaseSync(nativeDatabase);
        try {
          newer.prepare("UPDATE native_state SET value = ?").run("newer native state");
        } finally {
          newer.close();
        }
      });
      expect(yield* importer.run).toEqual({ importedCount: 0, skippedCount: 0 });
      expect(
        yield* Effect.sync(() => {
          const copied = new NodeSqlite.DatabaseSync(nativeDatabase, { readOnly: true });
          try {
            return copied.prepare("SELECT value FROM native_state").get() as { value: string };
          } finally {
            copied.close();
          }
        }),
      ).toEqual({ value: "newer native state" });
      for (const entry of expected) {
        const threadId = ThreadId.make(`import:antigravity:${entry.conversationId}`);
        expect((yield* events.read({ threadId }).pipe(Stream.runCollect)).length).toBe(
          eventCounts.get(threadId),
        );
        expect(
          (yield* projections.getThreadRecords(threadId, ["messages"])).messages.map(
            (message) => message.text,
          ),
        ).toEqual(entry.messages);
      }
      // The conversation continues in Antigravity before any T3 run: the
      // refreshed history and the native snapshot must advance together, or
      // a native resume would continue from the first-import snapshot.
      yield* Effect.sync(() => {
        const source = new NodeSqlite.DatabaseSync(appNativeDatabasePath);
        try {
          source.exec("PRAGMA busy_timeout = 1000");
          source.prepare("UPDATE native_state SET value = ?").run("refreshed native state");
        } finally {
          source.close();
        }
      });
      yield* writeTranscript(
        "antigravity-cli",
        appCliId,
        "transcript.jsonl",
        transcript("App prompt clone", "App reply clone", "gemini-3.8-flash-high") +
          record({
            step_index: 4,
            source: "USER_EXPLICIT",
            type: "USER_INPUT",
            status: "DONE",
            created_at: "2026-08-24T11:04:00.000Z",
            content: "<USER_REQUEST>App clone follow-up</USER_REQUEST>",
          }) +
          "\n" +
          record({
            step_index: 5,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-08-24T11:05:00.000Z",
            content: "App clone follow-up reply",
            model: "gemini-3.8-flash-high",
          }) +
          "\n",
        nowMs - 1_000,
      );
      expect(yield* importer.run).toEqual({ importedCount: 0, skippedCount: 0 });
      expect(
        yield* Effect.sync(() => {
          const copied = new NodeSqlite.DatabaseSync(nativeDatabase, { readOnly: true });
          try {
            return copied.prepare("SELECT value FROM native_state").get() as { value: string };
          } finally {
            copied.close();
          }
        }),
      ).toEqual({ value: "refreshed native state" });
      expect(
        (yield* projections.getThreadRecords(ThreadId.make(`import:antigravity:${appId}`), [
          "messages",
        ])).messages.map((message) => message.text),
      ).toEqual([
        "App prompt clone",
        "App reply clone",
        "App clone follow-up",
        "App clone follow-up reply",
      ]);
      expect(
        yield* fs.readFileString(
          path.join(
            antigravityDirectories.profile,
            "antigravity-acp",
            "brain",
            appCliId,
            "notes",
            "native.txt",
          ),
        ),
      ).toBe("copied brain file");
      expect(yield* runtimes.list()).toHaveLength(3);
      expect((yield* importer.scan).candidates).toEqual([
        {
          path: workspace,
          title: "my project",
          projectId,
          sources: ["antigravity"],
          threadCount: 3,
          lastActiveAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - 500)),
          alreadyImported: true,
          git: null,
        },
      ]);
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(persistence, NodeServices.layer, NodeCrypto.layerDigest)),
    ),
);

const ANTIGRAVITY_MODEL_SELECTION = {
  instanceId: ProviderInstanceId.make("antigravity"),
  model: "antigravity-default",
};

// One Antigravity conversation on disk plus the candidate the scanner would
// emit for it, importing into a fresh server base directory.
const makeAntigravityImportFixture = Effect.fn(function* (input: {
  readonly withDatabase: boolean;
  readonly brainSymlink?: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-imp-" }));
  const workspace = path.join(root, "workspace");
  const baseDir = path.join(root, "server");
  const conversationId = "047c62f6-607b-44db-bfbe-f83b67e9e8b1";
  const storeDir = path.join(root, "gemini", "antigravity");
  const transcriptPath = path.join(
    storeDir,
    "brain",
    conversationId,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
  yield* fs.makeDirectory(workspace, { recursive: true });
  yield* fs.makeDirectory(path.dirname(transcriptPath), { recursive: true });
  yield* fs.writeFileString(transcriptPath, "{}\n");
  const sourceDatabase = path.join(storeDir, "conversations", `${conversationId}.db`);
  const writeSourceState = (value: string) =>
    Effect.gen(function* () {
      yield* fs.makeDirectory(path.dirname(sourceDatabase), { recursive: true });
      yield* Effect.sync(() => {
        const database = new NodeSqlite.DatabaseSync(sourceDatabase);
        try {
          database.exec(
            "CREATE TABLE IF NOT EXISTS native_state (value TEXT NOT NULL); DELETE FROM native_state;",
          );
          database.prepare("INSERT INTO native_state VALUES (?)").run(value);
        } finally {
          database.close();
        }
      });
    });
  if (input.withDatabase) yield* writeSourceState("source snapshot");
  if (input.brainSymlink === true) {
    yield* fs.symlink(transcriptPath, path.join(storeDir, "brain", conversationId, "linked.jsonl"));
  }
  const directories = yield* resolveAntigravityInstanceDirectories(
    path.join(baseDir, "userdata"),
    ANTIGRAVITY_MODEL_SELECTION.instanceId,
  );
  const destinationDatabase = path.join(
    directories.profile,
    "antigravity-acp",
    "conversations",
    `${conversationId}.db`,
  );
  const readDestinationState = Effect.sync(() => {
    const database = new NodeSqlite.DatabaseSync(destinationDatabase, { readOnly: true });
    try {
      const row = database.prepare("SELECT value FROM native_state").get() as
        | { value: string }
        | undefined;
      return row?.value;
    } finally {
      database.close();
    }
  });
  const base = candidate(ANTIGRAVITY_MODEL_SELECTION, conversationId, "antigravity");
  const antigravityCandidate = {
    ...base,
    source: { ...base.source, filePath: transcriptPath },
    thread: {
      ...base.thread,
      nativeSessionId: conversationId,
      nativeStateSourceFilePaths: [transcriptPath],
    },
  } satisfies AgentSessionScanner.AgentSessionRecentThread;
  const runImport = (candidateOverride = antigravityCandidate) =>
    makeImporter([candidateOverride], Effect.void, undefined, undefined, undefined, {
      workspaceRoot: workspace,
      baseDir,
    }).pipe(Effect.flatMap((importer) => importer.run));
  return {
    conversationId,
    destinationDatabase,
    readDestinationState,
    runImport,
    threadId: importId(base),
    writeSourceState,
    antigravityCandidate,
  };
});

it.effect("re-import with runs leaves the Antigravity snapshot untouched", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sink = yield* EventSink.EventSinkV2;
    const fixture = yield* makeAntigravityImportFixture({ withDatabase: true });
    expect(yield* fixture.runImport()).toEqual({ importedCount: 1, skippedCount: 0 });
    expect(yield* fixture.readDestinationState).toBe("source snapshot");

    // A turn runs in T3 and advances the native snapshot; the source
    // conversation also moves on. The unchanged transcript re-imports
    // through the with-runs path, which must not refresh the snapshot.
    yield* Effect.sync(() => {
      const database = new NodeSqlite.DatabaseSync(fixture.destinationDatabase);
      try {
        database.prepare("UPDATE native_state SET value = ?").run("advanced in T3");
      } finally {
        database.close();
      }
    });
    yield* fixture.writeSourceState("continued outside T3");
    const { thread } = yield* projections.getThreadRecords(fixture.threadId, []);
    yield* sink.write({
      events: [
        {
          id: EventId.make(`${fixture.threadId}:run`),
          type: "run.updated",
          threadId: fixture.threadId,
          occurredAt: now,
          payload: {
            id: RunId.make(`${fixture.threadId}:run`),
            threadId: fixture.threadId,
            ordinal: 1,
            providerInstanceId: thread.providerInstanceId,
            modelSelection: thread.modelSelection,
            providerThreadId: null,
            userMessageId: MessageId.make(`${fixture.threadId}:prompt`),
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

    expect(yield* fixture.runImport()).toEqual({ importedCount: 0, skippedCount: 0 });
    expect(yield* fixture.readDestinationState).toBe("advanced in T3");
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(persistence, NodeServices.layer, NodeCrypto.layerDigest)),
  ),
);

it.effect("a missing Antigravity database stays unrecorded until it appears", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const fixture = yield* makeAntigravityImportFixture({ withDatabase: false });
    expect(yield* fixture.runImport()).toEqual({ importedCount: 1, skippedCount: 0 });
    expect(yield* fs.exists(fixture.destinationDatabase)).toBe(false);
    const pending = yield* runtimeOf(fixture.threadId);
    expect(
      (pending?.runtimePayload as { importedTranscripts?: unknown } | undefined)
        ?.importedTranscripts,
    ).toBeUndefined();

    // The database appears later: the retry copies it and records.
    yield* fixture.writeSourceState("late snapshot");
    expect(yield* fixture.runImport()).toEqual({ importedCount: 0, skippedCount: 0 });
    expect(yield* fixture.readDestinationState).toBe("late snapshot");
    const recorded = yield* runtimeOf(fixture.threadId);
    expect(
      (recorded?.runtimePayload as { importedTranscripts?: ReadonlyArray<unknown> } | undefined)
        ?.importedTranscripts,
    ).toHaveLength(1);
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(persistence, NodeServices.layer, NodeCrypto.layerDigest)),
  ),
);

it.effect("an unsafe Antigravity source records as history only", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const fixture = yield* makeAntigravityImportFixture({
      withDatabase: true,
      brainSymlink: true,
    });
    expect(yield* fixture.runImport()).toEqual({ importedCount: 1, skippedCount: 0 });
    expect(yield* fs.exists(fixture.destinationDatabase)).toBe(false);
    const recorded = yield* runtimeOf(fixture.threadId);
    expect(
      (recorded?.runtimePayload as { importedTranscripts?: ReadonlyArray<unknown> } | undefined)
        ?.importedTranscripts,
    ).toHaveLength(1);
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(persistence, NodeServices.layer, NodeCrypto.layerDigest)),
  ),
);
