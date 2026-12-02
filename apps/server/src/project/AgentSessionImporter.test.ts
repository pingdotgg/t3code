import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  type AgentSessionSource,
  type OrchestrationV2Run,
  type ServerSettingsError,
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  EventId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  MessageId,
  NodeId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  TurnItemId,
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
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionMaintenance from "../orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import {
  CLAUDE_MODEL_SELECTION,
  CODEX_MODEL_SELECTION,
} from "../orchestration-v2/testkit/fixtures/shared.ts";
import * as ProviderSessionRuntime from "../persistence/ProviderSessionRuntime.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AgentSessionImporter from "./AgentSessionImporter.ts";
import * as AgentSessionScanner from "./AgentSessionScanner.ts";
import * as ProjectService from "./ProjectService.ts";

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
  EffectOutbox.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
  ProviderSessionRuntime.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
  IdAllocator.layer,
  ProjectionMaintenance.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
);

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

const makeImporter = Effect.fn(function* (
  candidates: ReadonlyArray<AgentSessionScanner.AgentSessionRecentThread>,
  beforeTransaction: Effect.Effect<void> = Effect.void,
  getAdapter?: ProviderAdapterRegistry.ProviderAdapterRegistryV2Shape["get"],
  threadCommands?: ThreadCommandExecutor.ThreadCommandExecutor["Service"],
  settings: Layer.Layer<
    ServerSettings.ServerSettingsService,
    ServerSettingsError
  > = ServerSettings.layerTest(),
  realScan?: {
    readonly workspaceRoot: string;
    readonly scanner: AgentSessionScanner.AgentSessionScanner["Service"];
  },
) {
  const sql = yield* SqlClient.SqlClient;
  const events = yield* EventStore.EventStoreV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const published: Array<ApplicationStoredEvent> = [];
  const withTransaction: typeof sql.withTransaction = (effect) =>
    beforeTransaction.pipe(Effect.andThen(sql.withTransaction(effect)));
  const importSql = new Proxy(sql, {
    get: (target, key, receiver) =>
      key === "withTransaction" ? withTransaction : Reflect.get(target, key, receiver),
  });
  const sinkLayer = Layer.fresh(EventSink.layer).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(SqlClient.SqlClient, importSql),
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
  const context = yield* Layer.build(
    AgentSessionImporter.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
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
          realScan === undefined
            ? Layer.mock(AgentSessionScanner.AgentSessionScanner)({
                recentThreads: () => Stream.fromIterable(candidates),
              })
            : Layer.succeed(AgentSessionScanner.AgentSessionScanner, realScan.scanner),
          Layer.mock(ProjectService.ProjectService)({
            getById: () =>
              Effect.succeedSome({
                id: projectId,
                title: "Project",
                workspaceRoot: realScan?.workspaceRoot ?? "/workspace/project",
                defaultModelSelection: null,
                scripts: [],
                createdAt: timestamp,
                updatedAt: timestamp,
                deletedAt: null,
              }),
          }),
          Layer.mock(Orchestrator.OrchestratorV2)({
            getThreadRecords: (threadId, fields, filter) =>
              projections
                .getThreadRecords(threadId, fields, filter)
                .pipe(
                  Effect.mapError(
                    (cause) => new Orchestrator.OrchestratorProjectionError({ threadId, cause }),
                  ),
                ),
          }),
          Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)(
            getAdapter === undefined ? {} : { get: getAdapter },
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
    refreshCodexHistory: importer.refreshCodexHistory,
    published,
  };
});

it.effect(
  "ignores owned sessions, including archived and deleted threads, but imports other instances and unowned sessions",
  () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const events = yield* EventStore.EventStoreV2;
      const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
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
      unowned.worktree = { path: "/workspace/project/.claude/worktrees/feat", branch: "feat" };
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
        expect(yield* runtimes.getByThreadId({ threadId })).toEqual(Option.none());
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
        expect(Option.getOrThrow(yield* runtimes.getByThreadId({ threadId }))).toMatchObject({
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

it.effect("tolerates a missing transcript owner but propagates failed ownership reads", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
    const source = candidate(CODEX_MODEL_SELECTION, "ownership-read");
    const threadId = importId(source);
    yield* runtimes.upsert({
      threadId: ThreadId.make("missing-owner"),
      providerName: "codex",
      providerInstanceId: source.source.providerInstanceId,
      adapterKey: "codex",
      runtimeMode: "full-access",
      status: "stopped",
      lastSeenAt: timestamp,
      resumeCursor: null,
      runtimePayload: { importedTranscripts: [source.source] },
    });
    yield* runtimes.recordImportedTranscript({
      threadId: ThreadId.make("missing-owner"),
      source: source.source,
    });
    const importer = yield* makeImporter([source]);
    expect(yield* importer.run).toEqual({ importedCount: 1, skippedCount: 0 });

    yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json = '{}' WHERE thread_id = ${threadId}`;
    expect(yield* Effect.flip(importer.run)).toMatchObject({
      _tag: "AgentSessionScanError",
      operation: "read-projects",
      cause: {
        _tag: "OrchestratorProjectionError",
        threadId,
        cause: { _tag: "ProjectionStoreReadError" },
      },
    });
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("rechecks ownership after the import reaches the commit transaction", () =>
  Effect.gen(function* () {
    const enteringTransaction = yield* Deferred.make<void>();
    const continueTransaction = yield* Deferred.make<void>();
    const source = candidate(CODEX_MODEL_SELECTION, "claimed-during-import");
    const importer = yield* makeImporter(
      [source],
      Deferred.succeed(enteringTransaction, undefined).pipe(
        Effect.andThen(Deferred.await(continueTransaction)),
      ),
    );
    const pending = yield* Effect.forkScoped(importer.run);
    yield* Deferred.await(enteringTransaction);
    // Commit ownership after all pre-transaction reads, before the import acquires SQLite.
    const ownerId = yield* seedOwner(source);
    yield* Deferred.succeed(continueTransaction, undefined);
    expect(yield* Fiber.join(pending)).toEqual({ importedCount: 0, skippedCount: 0 });
    expect(yield* importer.run).toEqual({ importedCount: 0, skippedCount: 0 });
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const events = yield* EventStore.EventStoreV2;
    const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
    expect(yield* Effect.option(projections.getThread(importId(source)))).toEqual(Option.none());
    expect(yield* events.read({ threadId: importId(source) }).pipe(Stream.runCollect)).toEqual([]);
    expect(yield* runtimes.list()).toEqual([]);
    expect(importer.published).toEqual([]);
    expect(
      (yield* projections.getThreadRecords(ownerId, ["providerThreads"])).providerThreads[0]
        ?.appThreadId,
    ).toBe(ownerId);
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
      expect(Option.getOrThrow(yield* runtimes.getByThreadId({ threadId }))).toMatchObject({
        providerInstanceId: source.source.providerInstanceId,
        resumeCursor: { threadId: source.source.providerSessionId },
        runtimePayload: { importedTranscripts: [source.source] },
      });
    }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("counts only new threads when re-importing cached and recovered transcripts", () =>
  Effect.gen(function* () {
    const events = yield* EventStore.EventStoreV2;
    const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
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
    expect(
      Option.getOrThrow(yield* runtimes.getByThreadId({ threadId: importId(recovered) })),
    ).toMatchObject({
      runtimePayload: { importedTranscripts: [recovered.source, duplicate] },
    });
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("certifies new native history only with its messages after a partial import retry", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
    const original = candidate(CODEX_MODEL_SELECTION, "partial-retry");
    const threadId = importId(original);
    const importer = yield* makeImporter([original]);
    yield* sql`CREATE TEMP TRIGGER fail_runtime BEFORE INSERT ON provider_session_runtime BEGIN SELECT RAISE(ABORT, 'test runtime failure'); END`;
    expect(yield* importer.run).toEqual({ importedCount: 0, skippedCount: 1 });
    yield* sql`DROP TRIGGER fail_runtime`;
    expect(yield* runtimes.list()).toEqual([]);
    const continued = candidate(CODEX_MODEL_SELECTION, original.source.providerSessionId);
    continued.source.size = 200;
    continued.source.mtimeMs = 3;
    continued.thread.messages.push(
      { role: "user", text: "Continue outside T3", createdAt: timestamp },
      { role: "assistant", text: "Native continuation", createdAt: timestamp },
    );
    expect(yield* (yield* makeImporter([continued])).run).toEqual({
      importedCount: 0,
      skippedCount: 0,
    });
    expect(
      (yield* projections.getThreadRecords(threadId, ["messages"])).messages.map(
        (message) => message.text,
      ),
    ).toEqual(["Fix it", "Fixed", "Continue outside T3", "Native continuation"]);
    expect(Option.getOrThrow(yield* runtimes.getByThreadId({ threadId }))).toMatchObject({
      runtimePayload: { importedTranscripts: [continued.source] },
    });
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("appends new Codex messages to the existing import exactly once", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
    const first = candidate(CODEX_MODEL_SELECTION, "continued-in-codex");
    const replyAt = "2026-09-01T09:59:59.000Z";
    first.thread.messages[1] = { role: "assistant", text: "Fixed", createdAt: replyAt };
    const threadId = importId(first);
    expect(yield* (yield* makeImporter([first])).run).toEqual({
      importedCount: 1,
      skippedCount: 0,
    });
    const before = yield* projections.getThreadRecords(threadId, ["messages"]);

    const continued = candidate(CODEX_MODEL_SELECTION, first.source.providerSessionId);
    continued.thread.messages[1] = { role: "assistant", text: "Fixed", createdAt: replyAt };
    continued.source.size = 200;
    continued.source.mtimeMs = 3;
    continued.thread.messages.push(
      { role: "user", text: "Continue", createdAt: timestamp },
      { role: "assistant", text: "Continued", createdAt: timestamp },
    );
    const importer = yield* makeImporter([continued]);
    const results = yield* Effect.all([importer.run, importer.run], { concurrency: 2 });
    expect(results).toEqual([
      { importedCount: 0, skippedCount: 0 },
      { importedCount: 0, skippedCount: 0 },
    ]);
    expect(yield* importer.run).toEqual({ importedCount: 0, skippedCount: 0 });

    const recorded = AgentSessionScanner.decodeImportedTranscriptPayload(
      Option.getOrThrow(yield* runtimes.getByThreadId({ threadId })).runtimePayload,
    ).pipe(Option.getOrThrow).importedTranscripts;
    const after = yield* projections.getThreadRecords(threadId, ["messages", "turnItems"]);
    expect(recorded).toEqual([continued.source]);
    expect(after.thread).toEqual(before.thread);
    expect(after.messages.slice(0, 2)).toEqual(before.messages);
    expect(after.turnItems.map((item) => ("text" in item ? item.text : null))).toEqual([
      "Fix it",
      "Fixed",
      "Continue",
      "Continued",
    ]);
    expect(after.turnItems.map((item) => item.ordinal)).toEqual([1, 2, 3, 4]);
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("refreshes shared Codex history after a provider switch and a failed read", () =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = yield* seedOwner(candidate(CODEX_MODEL_SELECTION, "alternating-clients"));
    const {
      thread,
      providerThreads: [providerThread],
    } = yield* projections.getThreadRecords(threadId, ["providerThreads"]);
    expect(providerThread).toBeDefined();
    const nativeThread = providerThread!;
    const runId = RunId.make(`${threadId}:first`);
    const attemptId = RunAttemptId.make(`${runId}:1`);
    const nodeId = NodeId.make(`${runId}:root`);
    const localRun: OrchestrationV2Run = {
      id: runId,
      threadId,
      ordinal: 1,
      providerInstanceId: nativeThread.providerInstanceId,
      modelSelection: thread.modelSelection,
      providerThreadId: nativeThread.id,
      userMessageId: MessageId.make(`${runId}:user`),
      rootNodeId: nodeId,
      activeAttemptId: attemptId,
      status: "completed",
      requestedAt: now,
      startedAt: now,
      completedAt: now,
      checkpointId: null,
      contextHandoffId: null,
    };
    const laterRun: OrchestrationV2Run = {
      ...localRun,
      id: RunId.make(`${threadId}:second`),
      ordinal: 2,
      userMessageId: MessageId.make(`${threadId}:second:user`),
      rootNodeId: null,
      activeAttemptId: null,
      status: "queued",
      startedAt: null,
      completedAt: null,
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make(`${runId}:created`),
          type: "run.created",
          threadId,
          occurredAt: now,
          payload: localRun,
        },
        {
          id: EventId.make(`${runId}:native`),
          type: "provider-turn.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: ProviderTurnId.make(`${runId}:native`),
            providerThreadId: nativeThread.id,
            nodeId,
            runAttemptId: attemptId,
            nativeTurnRef: {
              driver: nativeThread.driver,
              nativeId: "local-turn",
              strength: "strong",
            },
            ordinal: 1,
            status: "completed",
            startedAt: now,
            completedAt: now,
          },
        },
        {
          id: EventId.make(`${laterRun.id}:created`),
          type: "run.created",
          threadId,
          occurredAt: now,
          payload: laterRun,
        },
      ],
    });

    const nativeTurn = (
      id: string,
      text: string,
      status: ProviderAdapter.ProviderAdapterV2HistoryTurn["status"] = "completed",
    ) => ({
      id,
      status,
      startedAt: now,
      completedAt: now,
      messages: [
        { role: "user" as const, text },
        { role: "assistant" as const, text: `Reply to ${text}` },
      ],
    });
    const nativeHistory = [
      nativeTurn("local-turn", "From T3"),
      nativeTurn("outside-1", "From Codex"),
      nativeTurn("outside-stopped", "Interrupted in Codex", "interrupted"),
      nativeTurn("outside-2", "Next Codex message", "inProgress"),
    ];
    nativeHistory[1]!.messages.splice(1, 0, { role: "user", text: "Steer from Codex" });
    const readAnchors: Array<string> = [];
    const requestedInstances: Array<ProviderInstanceId> = [];
    let failRead = false;
    const session = {
      readHistoryAfter: ({ nativeTurnId, providerThread }) =>
        Effect.suspend(() => {
          readAnchors.push(nativeTurnId);
          if (failRead) {
            return Effect.fail(
              new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                driver: providerThread.driver,
                providerThreadId: providerThread.id,
              }),
            );
          }
          const anchor = nativeHistory.findIndex((turn) => turn.id === nativeTurnId);
          return Effect.succeed(anchor < 0 ? [] : nativeHistory.slice(anchor + 1));
        }),
    } satisfies Pick<ProviderAdapter.ProviderAdapterV2SessionRuntime, "readHistoryAfter">;
    const adapter = {
      openSession: () => Effect.succeed(session),
    } as unknown as ProviderAdapter.ProviderAdapterV2["Service"];
    const getAdapter = (instanceId: ProviderInstanceId) =>
      Effect.sync(() => {
        requestedInstances.push(instanceId);
        return adapter;
      });
    const importer = yield* makeImporter([], Effect.void, getAdapter);
    const refresh = importer.refreshCodexHistory({ threadId });

    expect(yield* refresh).toBe(0);
    expect(readAnchors).toEqual([]);
    yield* sink.write({
      events: [
        {
          id: EventId.make(`${laterRun.id}:cancelled`),
          type: "run.updated",
          threadId,
          occurredAt: now,
          payload: { ...laterRun, status: "cancelled", completedAt: now },
        },
      ],
    });
    const copies = yield* Effect.all([refresh, refresh], { concurrency: 2 });
    expect(copies.toSorted()).toEqual([0, 1]);
    expect(readAnchors).toEqual(["local-turn", "outside-1"]);
    expect(requestedInstances.at(-1)).toBe(nativeThread.providerInstanceId);
    nativeHistory[3] = nativeTurn("outside-2", "Next Codex message");
    expect(yield* refresh).toBe(1);

    nativeHistory.push(nativeTurn("missed", "Missed Codex message"));
    failRead = true;
    expect(yield* refresh).toBe(0);
    const continuedId = RunId.make(`${threadId}:continued`);
    const continuedAttemptId = RunAttemptId.make(`${continuedId}:1`);
    const continuedNodeId = NodeId.make(`${continuedId}:root`);
    const checkpointId = CheckpointId.make(`${continuedId}:checkpoint`);
    const checkpointRef = CheckpointRef.make("refs/t3/checkpoints/continued");
    const alternateInstanceId = ProviderInstanceId.make("codex-shared-home");
    const continuedRun: OrchestrationV2Run = {
      ...localRun,
      id: continuedId,
      ordinal: 5,
      providerInstanceId: alternateInstanceId,
      modelSelection: { ...localRun.modelSelection, instanceId: alternateInstanceId },
      rootNodeId: continuedNodeId,
      activeAttemptId: continuedAttemptId,
      checkpointId,
    };
    const backgroundCommand = {
      id: TurnItemId.make(`${continuedId}:background`),
      threadId,
      runId: continuedId,
      nodeId: continuedNodeId,
      providerThreadId: nativeThread.id,
      providerTurnId: ProviderTurnId.make(`${continuedId}:native`),
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 2,
      status: "running" as const,
      title: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "command_execution" as const,
      input: "build",
    };
    yield* sink.write({
      events: [
        // Resuming in a Codex instance with the same home retains the native thread and its turns.
        {
          id: EventId.make(`${continuedId}:shared-home-switch`),
          type: "provider-thread.updated",
          threadId,
          occurredAt: now,
          payload: {
            ...nativeThread,
            providerInstanceId: alternateInstanceId,
            lastRunOrdinal: continuedRun.ordinal,
          },
        },
        {
          id: EventId.make(`${continuedId}:created`),
          type: "run.created",
          threadId,
          occurredAt: now,
          payload: continuedRun,
        },
        {
          id: EventId.make(checkpointId),
          type: "checkpoint.captured",
          threadId,
          occurredAt: now,
          payload: {
            id: checkpointId,
            threadId,
            scopeId: CheckpointScopeId.make(`${threadId}:scope`),
            runId: continuedId,
            nodeId: continuedNodeId,
            parentCheckpointId: null,
            ordinalWithinScope: 5,
            appRunOrdinal: 5,
            ref: checkpointRef,
            status: "ready",
            files: [],
            capturedAt: now,
          },
        },
        {
          id: EventId.make(`${continuedId}:native`),
          type: "provider-turn.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: ProviderTurnId.make(`${continuedId}:native`),
            providerThreadId: nativeThread.id,
            nodeId: continuedNodeId,
            runAttemptId: continuedAttemptId,
            nativeTurnRef: {
              driver: nativeThread.driver,
              nativeId: "continued",
              strength: "strong",
            },
            ordinal: 4,
            status: "completed",
            startedAt: now,
            completedAt: now,
          },
        },
        {
          id: EventId.make(`${continuedId}:prompt`),
          type: "turn-item.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(`${continuedId}:prompt`),
            threadId,
            runId: continuedId,
            nodeId: continuedNodeId,
            providerThreadId: nativeThread.id,
            providerTurnId: ProviderTurnId.make(`${continuedId}:native`),
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "user_message",
            messageId: continuedRun.userMessageId,
            createdBy: "user",
            creationSource: "web",
            inputIntent: "turn_start",
            text: "Continued in T3",
            attachments: [],
          },
        },
        {
          id: EventId.make(`${continuedId}:background-started`),
          type: "turn-item.updated",
          threadId,
          occurredAt: now,
          payload: backgroundCommand,
        },
      ],
    });
    nativeHistory.push(nativeTurn("continued", "Continued in T3"));
    failRead = false;
    const restarted = yield* makeImporter(
      [],
      sink
        .write({
          events: [
            {
              id: EventId.make(`${continuedId}:background-finished`),
              type: "turn-item.updated",
              threadId,
              occurredAt: now,
              payload: {
                ...backgroundCommand,
                status: "completed",
                completedAt: now,
                output: "Build succeeded",
              },
            },
          ],
        })
        .pipe(Effect.orDie, Effect.asVoid),
      getAdapter,
    );
    expect(yield* restarted.refreshCodexHistory({ threadId })).toBe(1);
    expect(yield* refresh).toBe(0);
    expect(readAnchors.slice(-3)).toEqual(["outside-2", "outside-2", "continued"]);
    expect(requestedInstances.slice(-2)).toEqual([alternateInstanceId, alternateInstanceId]);

    const after = yield* projections.getThreadRecords(threadId, [
      "runs",
      "turnItems",
      "providerTurns",
      "checkpoints",
    ]);
    expect(after.runs.map((run) => run.ordinal)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(after.runs.at(-1)?.id).toBe(continuedId);
    expect(after.checkpoints).toMatchObject([
      {
        id: checkpointId,
        runId: continuedId,
        ordinalWithinScope: 5,
        appRunOrdinal: 6,
        ref: checkpointRef,
      },
    ]);
    expect(after.providerTurns.map((turn) => turn.nativeTurnRef?.nativeId)).toEqual([
      "local-turn",
      "outside-1",
      "outside-2",
      "missed",
      "continued",
    ]);
    expect(after.turnItems.flatMap((item) => ("text" in item ? [item.text] : []))).toEqual([
      "From Codex",
      "Steer from Codex",
      "Reply to From Codex",
      "Next Codex message",
      "Reply to Next Codex message",
      "Missed Codex message",
      "Reply to Missed Codex message",
      "Continued in T3",
    ]);
    expect(
      after.turnItems.filter(
        (item) =>
          item.type === "user_message" && item.runId === `codex-history:${threadId}:outside-1`,
      ),
    ).toMatchObject([
      { creationSource: "provider", inputIntent: "turn_start", providerThreadId: nativeThread.id },
      { creationSource: "provider", inputIntent: "steer", providerThreadId: nativeThread.id },
    ]);
    expect(after.turnItems.at(-1)).toMatchObject({
      id: backgroundCommand.id,
      ordinal: 6_000_002,
      status: "completed",
      output: "Build succeeded",
    });
    expect(after.turnItems[0]?.ordinal).toBeGreaterThan(2_000_000);
    expect(after.thread.id).toBe(threadId);

    // A held run submitted before the continuation can reach Codex after it.
    const heldAttemptId = RunAttemptId.make(`${laterRun.id}:1`);
    const heldNodeId = NodeId.make(`${laterRun.id}:root`);
    yield* sink.write({
      events: [
        {
          id: EventId.make(`${laterRun.id}:held-completed`),
          type: "run.updated",
          threadId,
          occurredAt: now,
          payload: {
            ...laterRun,
            activeAttemptId: heldAttemptId,
            rootNodeId: heldNodeId,
            status: "completed",
            startedAt: now,
            completedAt: now,
          },
        },
        {
          id: EventId.make(`${laterRun.id}:held-native`),
          type: "provider-turn.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: ProviderTurnId.make(`${laterRun.id}:held-native`),
            providerThreadId: nativeThread.id,
            nodeId: heldNodeId,
            runAttemptId: heldAttemptId,
            nativeTurnRef: { driver: nativeThread.driver, nativeId: "held", strength: "strong" },
            ordinal: 6,
            status: "completed",
            startedAt: now,
            completedAt: now,
          },
        },
      ],
    });
    nativeHistory.push(
      nativeTurn("before-held", "Before the held run"),
      nativeTurn("held", "Held"),
    );
    expect(yield* refresh).toBe(0);
    expect(yield* refresh).toBe(0);
    expect(readAnchors.slice(-2)).toEqual(["continued", "continued"]);
    expect((yield* projections.getThreadRecords(threadId, ["turnItems"])).turnItems).toEqual(
      after.turnItems,
    );

    yield* sink.write({
      repositionRunItems: true,
      events: [
        {
          id: EventId.make(`${continuedId}:background-rechecked`),
          type: "turn-item.updated",
          threadId,
          occurredAt: now,
          payload: {
            ...backgroundCommand,
            status: "completed",
            completedAt: now,
            output: "Build succeeded after retry",
          },
        },
        {
          id: EventId.make(`${continuedId}:moved-again`),
          type: "run.updated",
          threadId,
          occurredAt: now,
          payload: { ...continuedRun, ordinal: 7 },
        },
      ],
    });
    const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"]);
    expect(turnItems.find((item) => item.id === backgroundCommand.id)).toMatchObject({
      ordinal: 7_000_002,
      status: "completed",
      output: "Build succeeded after retry",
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

it.effect("a purge already under way leaves a re-imported deleted thread its history", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
    const sink = yield* EventSink.EventSinkV2;
    const session = candidate(CODEX_MODEL_SELECTION, "restored-during-purge");
    const threadId = importId(session);
    yield* (yield* makeImporter([session])).run;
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
            status: "completed",
            requestedAt: now,
            startedAt: now,
            completedAt: now,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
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

    // The sweep has selected the thread and removed its first batch when the import runs.
    const importer = yield* makeImporter([session]);
    let results: ReadonlyArray<{ readonly importedCount: number }> = [];
    yield* maintenance.pruneEventStore(
      Effect.suspend(() =>
        results.length > 0
          ? Effect.void
          : importer.run.pipe(
              Effect.map((result) => {
                results = [result];
              }),
              Effect.orDie,
            ),
      ),
    );

    const restored = yield* projections.getThreadRecords(threadId, ["messages", "runs"]);
    expect({
      results,
      deletedAt: restored.thread.deletedAt,
      title: restored.thread.title,
      messages: restored.messages.map((message) => message.text),
      runs: restored.runs,
    }).toEqual({
      results: [{ importedCount: 1, skippedCount: 0 }],
      deletedAt: null,
      title: thread.title,
      messages: ["Fix it", "Fixed"],
      runs: [],
    });
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("re-import waits for a deleted thread's queued teardown before bringing it back", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sink = yield* EventSink.EventSinkV2;
    const session = candidate(CODEX_MODEL_SELECTION, "teardown-pending");
    const threadId = importId(session);
    yield* (yield* makeImporter([session])).run;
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
    yield* sql`
      INSERT INTO orchestration_v2_effect_outbox (
        effect_id, command_id, thread_id, effect_type, payload_json, status,
        available_at, created_at, updated_at
      ) VALUES (
        'effect:teardown-pending', 'command:teardown-pending', ${threadId}, 'terminal.cleanup',
        '{"type":"terminal.cleanup"}', 'pending', ${timestamp}, ${timestamp}, ${timestamp}
      )
    `;

    expect(yield* (yield* makeImporter([session])).run).toEqual({
      importedCount: 0,
      skippedCount: 1,
    });
    expect((yield* projections.getThreadRecords(threadId, [])).thread.deletedAt).toEqual(now);

    yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'succeeded'`;
    expect(yield* (yield* makeImporter([session])).run).toEqual({
      importedCount: 1,
      skippedCount: 0,
    });
    expect((yield* projections.getThreadRecords(threadId, [])).thread.deletedAt).toBeNull();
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
      const opened: Array<ProviderAdapter.ProviderAdapterV2OpenSessionInput> = [];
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
      const adapter = {
        openSession: (input: ProviderAdapter.ProviderAdapterV2OpenSessionInput) =>
          Effect.acquireRelease(
            Effect.sync(() => {
              opened.push(input);
              return {
                readThreadSnapshot: ({ providerThread }) =>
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
              } as Pick<ProviderAdapter.ProviderAdapterV2SessionRuntime, "readThreadSnapshot">;
            }),
            () =>
              Effect.sync(() => {
                closed = true;
              }),
          ),
      } as unknown as ProviderAdapter.ProviderAdapterV2["Service"];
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
    const adapter = {
      openSession: () =>
        Effect.suspend(() => {
          if (!closed) {
            return Effect.addFinalizer(() =>
              Effect.sync(() => {
                closed = true;
              }),
            ).pipe(
              Effect.andThen(Deferred.succeed(opened, undefined)),
              Effect.andThen(Effect.never),
            );
          }
          return Effect.succeed({
            readThreadSnapshot: ({ providerThread }) =>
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
          } as Pick<ProviderAdapter.ProviderAdapterV2SessionRuntime, "readThreadSnapshot">);
        }),
    } as unknown as ProviderAdapter.ProviderAdapterV2["Service"];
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
  const adapter = {
    openSession: () =>
      Effect.succeed({
        readThreadSnapshot: ({ providerThread }) =>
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
      } as Pick<ProviderAdapter.ProviderAdapterV2SessionRuntime, "readThreadSnapshot">),
  } as unknown as ProviderAdapter.ProviderAdapterV2["Service"];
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

it.effect("keeps a thread edit made while the native history loads", () =>
  Effect.gen(function* () {
    const result = yield* importDuringCommand("renamed-during-load", (thread) => [
      {
        id: EventId.make(`${thread.id}:renamed`),
        type: "thread.metadata-updated",
        threadId: thread.id,
        occurredAt: now,
        payload: { ...thread, title: "Renamed" },
      },
    ]);
    expect(result.imported).toBe(1);
    expect(result.thread.title).toBe("Renamed");
    expect(result.thread.historyOrigin).toBe("v1_import");
    expect(result.items).toHaveLength(1);
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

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

it.effect("imports under a policy ceiling in the project's default, kept under the ceiling", () =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const runtimes = yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository;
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
    expect(Option.getOrThrow(yield* runtimes.getByThreadId({ threadId })).runtimeMode).toBe(
      "auto-accept-edits",
    );
  }).pipe(Effect.scoped, Effect.provide(persistence)),
);

it.effect("repeated imports reach linked-worktree sessions behind the scan budget", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-import-worktree-budget-" });
    const repo = path.join(root, "repo");
    const worktree = path.join(root, "feature");
    const worktreeGitDir = path.join(repo, ".git", "worktrees", "feature");
    yield* fs.makeDirectory(worktreeGitDir, { recursive: true });
    yield* fs.makeDirectory(worktree);
    yield* fs.writeFileString(path.join(repo, ".git", "config"), "[core]\n");
    yield* fs.writeFileString(path.join(worktreeGitDir, "commondir"), "../..\n");
    yield* fs.writeFileString(path.join(worktreeGitDir, "HEAD"), "ref: refs/heads/feature\n");
    yield* fs.writeFileString(path.join(worktree, ".git"), `gitdir: ${worktreeGitDir}\n`);

    const claudeHome = path.join(root, "claude");
    const codexHome = path.join(root, "codex");
    const sessions = path.join(codexHome, "sessions", "2026", "09", "01");
    yield* fs.makeDirectory(sessions, { recursive: true });
    const nowMs = DateTime.toEpochMillis(now);
    yield* TestClock.setTime(nowMs);
    // One more session than the 100-transcript scan budget, all run in the linked worktree.
    for (let index = 0; index < 101; index++) {
      const file = path.join(sessions, `rollout-${String(index).padStart(3, "0")}.jsonl`);
      const records = [
        { type: "session_meta", payload: { id: `session-${index}`, cwd: worktree } },
        { type: "event_msg", payload: { type: "user_message", message: `Request ${index}` } },
        {
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "Done" }],
          },
        },
      ];
      yield* fs.writeFileString(
        file,
        records.map((record) => JSON.stringify(record) + "\n").join(""),
      );
      const modifiedAtSeconds = nowMs / 1000 - (index + 1);
      yield* fs.utimes(file, modifiedAtSeconds, modifiedAtSeconds);
    }

    const scannerContext = yield* Layer.build(
      AgentSessionScanner.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            ServerConfig.layerTest(claudeHome, { prefix: "t3-import-budget-config-" }),
            ServerSettings.layerTest({
              providerInstances: {
                [ProviderInstanceId.make("claudeAgent")]: {
                  driver: ProviderDriverKind.make("claudeAgent"),
                  config: { homePath: claudeHome },
                },
                [ProviderInstanceId.make("codex")]: {
                  driver: ProviderDriverKind.make("codex"),
                  config: { homePath: codexHome },
                },
                // Keeps the default Pi instance off the developer's real ~/.pi.
                [ProviderInstanceId.make("pi")]: {
                  driver: ProviderDriverKind.make("pi"),
                  enabled: false,
                  config: {},
                },
              },
            }),
            Layer.mock(ProjectStore.ProjectStoreV2)({ listShells: () => Effect.succeed([]) }),
            Layer.succeed(
              ProviderSessionRuntime.ProviderSessionRuntimeRepository,
              yield* ProviderSessionRuntime.ProviderSessionRuntimeRepository,
            ),
          ),
        ),
      ),
    );
    const importer = yield* makeImporter([], Effect.void, undefined, undefined, undefined, {
      workspaceRoot: repo,
      scanner: Context.get(scannerContext, AgentSessionScanner.AgentSessionScanner),
    });

    expect(yield* importer.run).toEqual({ importedCount: 100, skippedCount: 1 });
    expect(yield* importer.run).toEqual({ importedCount: 1, skippedCount: 0 });
    const oldest = yield* ProjectionStore.ProjectionStoreV2.pipe(
      Effect.flatMap((projections) =>
        projections.getThread(ThreadId.make("import:codex:session-100")),
      ),
    );
    expect(oldest.worktreePath).toBe(worktree);
  }).pipe(Effect.scoped, Effect.provide(Layer.merge(persistence, NodeServices.layer))),
);
