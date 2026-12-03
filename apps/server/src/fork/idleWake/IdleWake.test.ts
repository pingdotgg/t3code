import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EventId,
  IDLE_WAKE_WS_METHODS,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  WsRpcGroup,
  type AuthEnvironmentScope,
  type IdleWakeScheduleInput,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as RpcTest from "effect/rpc/RpcTest";

import * as RpcAuthorization from "../../auth/RpcAuthorization.ts";
import * as CheckpointStore from "../../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../../config.ts";
import * as McpSessionRegistryTestkit from "../../mcp/McpSessionRegistry.testkit.ts";
import { CodexProviderCapabilitiesV2 } from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderTurnStartServiceTestkit from "../../orchestration-v2/ProviderTurnStartService.testkit.ts";
import * as RuntimeLayer from "../../orchestration-v2/runtimeLayer.ts";
import * as ThreadCommandExecutor from "../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProjectEnrichmentService from "../../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as ModelManifest from "../../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as Scheduler from "../../scheduling/Scheduler.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as SourceControlProviderRegistry from "../../sourceControl/SourceControlProviderRegistry.ts";
import * as VcsDriverRegistry from "../../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../../workspace/WorkspacePaths.ts";
import {
  decideIdleWake,
  decideIdleWakeInflight,
  IDLE_WAKE_DEFAULT_PROMPT,
  IDLE_WAKE_EXPIRE_AFTER_MS,
  IDLE_WAKE_RECHECK_MS,
  IDLE_WAKE_RETRY_BACKOFF_MS,
  IdleWake,
  idleWakeCommand,
  idleWakeDispatchRefusal,
  layer as layerIdleWake,
  layerWorker,
  MAX_WAKE_RETRIES,
  type IdleWakeFacts,
  type IdleWakeInflightFacts,
} from "./IdleWake.ts";

type MessageDispatch = Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;

const startMs = Date.parse("2026-11-16T00:00:00.000Z");
const at = (minutes: number) => DateTime.makeUnsafe(startMs + minutes * 60 * 1_000);
const iso = (minutes: number) => DateTime.formatIso(at(minutes));
const codex = ProviderInstanceId.make("codex");
const projectId = ProjectId.make("project:idle-wake");

const runEvent = (
  threadId: ThreadId,
  ordinal: number,
  status: OrchestrationV2Run["status"],
  type: "run.created" | "run.updated" = "run.created",
): OrchestrationV2DomainEvent =>
  ({
    id: EventId.make(`event:${threadId}:run:${ordinal}:${status}`),
    type,
    threadId,
    occurredAt: at(0),
    payload: {
      id: RunId.make(`run:${threadId}:${ordinal}`),
      threadId,
      ordinal,
      providerInstanceId: codex,
      modelSelection: { instanceId: codex, model: "gpt-5.4" },
      providerThreadId: null,
      userMessageId: MessageId.make(`message:${threadId}:${ordinal}`),
      rootNodeId: NodeId.make(`node:${threadId}:${ordinal}`),
      activeAttemptId: null,
      status,
      requestedAt: at(0),
      startedAt: at(0),
      completedAt: status === "running" || status === "queued" ? null : at(0),
      checkpointId: null,
      contextHandoffId: null,
    },
  }) as OrchestrationV2DomainEvent;

const seedThread = (
  key: string,
  options: {
    readonly run?: OrchestrationV2Run["status"];
    readonly archivedAt?: DateTime.Utc;
    readonly deletedAt?: DateTime.Utc;
    readonly settledOverride?: "settled";
    readonly snoozedUntil?: DateTime.Utc;
    readonly pendingRequest?: true;
    readonly instanceId?: ProviderInstanceId;
    /** The thread's run failed on a usage limit that resets then, or at an unknown time. */
    readonly usageLimitResetAt?: DateTime.Utc | null;
  } = {},
) =>
  Effect.gen(function* () {
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const threadId = ThreadId.make(`thread:${key}`);
    const instanceId = options.instanceId ?? codex;
    yield* store.apply({
      id: EventId.make(`event:${key}:created`),
      type: "thread.created",
      threadId,
      occurredAt: at(0),
      payload: {
        createdBy: "user",
        creationSource: "web",
        id: threadId,
        projectId,
        title: key,
        providerInstanceId: instanceId,
        modelSelection: { instanceId, model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        activeProviderThreadId: null,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdAt: at(0),
        updatedAt: at(0),
        archivedAt: options.archivedAt ?? null,
        settledOverride: options.settledOverride ?? null,
        ...(options.snoozedUntil === undefined ? {} : { snoozedUntil: options.snoozedUntil }),
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: options.deletedAt ?? null,
      },
    } as OrchestrationV2DomainEvent);
    if (options.run !== undefined) yield* store.apply(runEvent(threadId, 1, options.run));
    if (options.usageLimitResetAt !== undefined) {
      yield* store.apply(runEvent(threadId, 1, "failed"));
      yield* store.apply({
        id: EventId.make(`event:${key}:limit`),
        type: "turn-item.updated",
        threadId,
        occurredAt: at(0),
        payload: {
          id: TurnItemId.make(`item:${key}:limit`),
          threadId,
          runId: RunId.make(`run:${threadId}:1`),
          nodeId: NodeId.make(`node:${threadId}:1`),
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 101,
          title: null,
          startedAt: at(0),
          completedAt: at(0),
          updatedAt: at(0),
          type: "error",
          status: "failed",
          failure: {
            class: "usage_limit",
            message: "Usage limit reached.",
            code: null,
            retryable: null,
            resetAt:
              options.usageLimitResetAt === null
                ? null
                : DateTime.formatIso(options.usageLimitResetAt),
          },
        },
      } as OrchestrationV2DomainEvent);
    }
    if (options.pendingRequest) {
      yield* store.apply({
        id: EventId.make(`event:${key}:request`),
        type: "runtime-request.updated",
        threadId,
        occurredAt: at(0),
        payload: {
          id: RuntimeRequestId.make(`request:${key}`),
          nodeId: NodeId.make(`node:${key}`),
          providerTurnId: null,
          nativeRequestRef: null,
          kind: "user_input",
          status: "pending",
          responseCapability: { type: "message" },
          createdAt: at(0),
          resolvedAt: null,
        },
      } as OrchestrationV2DomainEvent);
    }
    return threadId;
  }).pipe(Effect.orDie);

const finishRun = (threadId: ThreadId) =>
  ProjectionStore.ProjectionStoreV2.pipe(
    Effect.flatMap((store) => store.apply(runEvent(threadId, 1, "completed", "run.updated"))),
    Effect.orDie,
  );

const layerDatabase = ProjectionStore.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(SqlitePersistence.layerMemory, NodeCrypto.layer, NodePath.layer),
  ),
);

/** Guard files the fake file system holds, and every wake the fake orchestrator accepted. */
const makeWorld = (options: { readonly createRuns?: boolean } = {}) =>
  Effect.gen(function* () {
    const files = new Set<string>();
    const dispatched: Array<MessageDispatch> = [];
    const seen: Array<string> = [];
    const createdRuns: Array<{
      readonly threadId: ThreadId;
      readonly ordinal: number;
      readonly runId: RunId;
    }> = [];
    // Like the orchestrator's command receipts: a used id replays its first result.
    const accepted = new Map<string, ReadonlyArray<OrchestrationV2StoredEvent>>();
    const rejected = new Set<string>();
    const failures: Array<"busy" | "refused" | "unknown"> = [];
    const domainEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const ordinalByThread = new Map<ThreadId, number>();
    const layerWorld = Layer.mergeAll(
      Scheduler.layer,
      FileSystem.layerNoop({ exists: (path) => Effect.succeed(files.has(path)) }),
      Layer.effect(
        ThreadManagement.ThreadManagementService,
        Effect.gen(function* () {
          const store = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
          return {
            streamDomainEvents: Stream.fromQueue(domainEvents),
            dispatch: (command: OrchestrationV2Command) =>
              Effect.gen(function* () {
                if (command.type !== "message.dispatch") {
                  return yield* Effect.die("The sweep sends only messages.");
                }
                const { commandId } = command;
                seen.push(commandId);
                if (rejected.has(commandId)) {
                  return yield* new Orchestrator.OrchestratorCommandPreviouslyRejectedError({
                    commandId,
                    commandType: command.type,
                    detail: "refused",
                  });
                }
                const prior = accepted.get(commandId);
                if (prior !== undefined) {
                  return { sequence: 0, storedEvents: prior, replayed: true as const };
                }
                const failure = failures.shift();
                if (failure === "busy") {
                  return yield* new Orchestrator.OrchestratorIdleWakeNotIdleError({
                    commandId,
                    threadId: command.threadId,
                    reason: "live_run",
                  });
                }
                if (failure === "refused") {
                  rejected.add(commandId);
                  return yield* new Orchestrator.OrchestratorCommandRejectedError({
                    commandId,
                    commandType: command.type,
                    cause: "refused",
                  });
                }
                let storedEvents: ReadonlyArray<OrchestrationV2StoredEvent> = [];
                if (options.createRuns && store._tag === "Some") {
                  const ordinal = (ordinalByThread.get(command.threadId) ?? 1) + 1;
                  ordinalByThread.set(command.threadId, ordinal);
                  const event = runEvent(command.threadId, ordinal, "running", "run.created");
                  yield* store.value.apply(event).pipe(Effect.orDie);
                  const runId = (event.payload as OrchestrationV2Run).id;
                  createdRuns.push({ threadId: command.threadId, ordinal, runId });
                  storedEvents = [
                    {
                      sequence: ordinal,
                      commandId,
                      event,
                    } as OrchestrationV2StoredEvent,
                  ];
                }
                accepted.set(commandId, storedEvents);
                dispatched.push(command);
                // The send is committed, but its caller never hears so.
                if (failure === "unknown") return yield* Effect.die("lost after commit");
                return { sequence: 0, storedEvents };
              }),
          } as unknown as ThreadManagement.ThreadManagementService["Service"];
        }),
      ),
      Layer.mock(ServerSettings.ServerSettingsService)({
        getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
      }),
    );
    const emitEvent = (event: OrchestrationV2DomainEvent) => Queue.offer(domainEvents, event);
    const endCreatedRun = (index: number, status: OrchestrationV2Run["status"], emit = true) =>
      Effect.gen(function* () {
        const created = createdRuns[index]!;
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const event = runEvent(created.threadId, created.ordinal, status, "run.updated");
        yield* store.apply(event).pipe(Effect.orDie);
        if (emit) yield* emitEvent(event);
      });
    return {
      files,
      dispatched,
      seen,
      createdRuns,
      emitEvent,
      endCreatedRun,
      failNextDispatch: (failure: "busy" | "refused" | "unknown") => {
        failures.push(failure);
      },
      layerWorld,
    };
  });

const schedule = (input: IdleWakeScheduleInput) =>
  IdleWake.pipe(Effect.flatMap((idleWake) => idleWake.schedule(input)));

const pendingRows = SqlClient.SqlClient.pipe(
  Effect.flatMap(
    (sql) =>
      sql<{
        readonly thread_id: string;
        readonly wake_at_ms: number;
      }>`SELECT thread_id, wake_at_ms FROM fork_idle_wakes ORDER BY thread_id`,
  ),
  Effect.map((rows) => rows.map((row) => row.thread_id)),
  Effect.orDie,
);

const dispatchedTo = (dispatched: ReadonlyArray<MessageDispatch>) =>
  dispatched.map((command) => command.threadId).toSorted();

describe("decideIdleWake", () => {
  const idle: IdleWakeFacts = {
    wakeAtMs: 1_000,
    guard: "none",
    thread: { deleted: false, archived: false, settled: false, snoozedUntilMs: undefined },
    busy: undefined,
    pendingRequest: false,
    providerEnabled: true,
    usageLimit: undefined,
    nowMs: 2_000,
  };
  const thread = idle.thread!;
  const recheck = 2_000 + IDLE_WAKE_RECHECK_MS;

  it("wakes a due idle thread whose guard, if any, exists", () => {
    assert.deepStrictEqual(decideIdleWake(idle), { kind: "wake" });
    assert.deepStrictEqual(decideIdleWake({ ...idle, guard: "present" }), { kind: "wake" });
  });

  it("drops a wake whose guard is gone, even on a busy thread", () => {
    assert.deepStrictEqual(decideIdleWake({ ...idle, guard: "missing", busy: "live_run" }), {
      kind: "drop",
      reason: "guard_missing",
    });
  });

  it("drops a wake no thread can take", () => {
    const cases = [
      [{ thread: undefined }, "thread_missing"],
      [{ thread: { ...thread, deleted: true } }, "deleted"],
      [{ thread: { ...thread, archived: true } }, "archived"],
      [{ thread: { ...thread, settled: true } }, "settled"],
      [{ busy: "live_run", nowMs: 1_000 + IDLE_WAKE_EXPIRE_AFTER_MS + 1 }, "expired"],
      [
        { usageLimit: { resetAtMs: undefined }, nowMs: 1_000 + IDLE_WAKE_EXPIRE_AFTER_MS + 1 },
        "expired",
      ],
    ] as const;
    for (const [facts, reason] of cases) {
      assert.deepStrictEqual(decideIdleWake({ ...idle, ...facts }), { kind: "drop", reason });
    }
  });

  it("keeps a wake pending while the thread cannot take it yet", () => {
    const cases = [
      [{ wakeAtMs: 5_000 }, "not_yet", 5_000],
      [{ guard: "unreadable" }, "guard_unreadable", recheck],
      [{ busy: "live_run" }, "live_run", recheck],
      [{ busy: "queued_run" }, "queued_run", recheck],
      [{ pendingRequest: true }, "pending_request", recheck],
      [{ providerEnabled: false }, "provider_disabled", recheck],
      [{ thread: { ...thread, snoozedUntilMs: 9_000 } }, "snoozed", 9_000],
      [{ usageLimit: { resetAtMs: 7_000 } }, "usage_limit", 7_000],
      [
        { usageLimit: { resetAtMs: 7_000 }, thread: { ...thread, snoozedUntilMs: 9_000 } },
        "usage_limit",
        9_000,
      ],
      // A limit with no known reset is checked again until it clears or the wake expires.
      [{ usageLimit: { resetAtMs: undefined } }, "usage_limit", recheck],
    ] as const;
    for (const [facts, reason, retryAtMs] of cases) {
      assert.deepStrictEqual(decideIdleWake({ ...idle, ...facts }), {
        kind: "wait",
        reason,
        retryAtMs,
      });
    }
    // A reset or snooze already past blocks nothing.
    assert.deepStrictEqual(
      decideIdleWake({
        ...idle,
        usageLimit: { resetAtMs: 1_500 },
        thread: { ...thread, snoozedUntilMs: 1_500 },
      }),
      { kind: "wake" },
    );
  });

  it("derives the command and message ids from the wake", () => {
    const threadId = ThreadId.make("thread:a");
    const command = idleWakeCommand({
      wakeId: "w1",
      version: 1,
      attempt: 0,
      threadId,
      prompt: null,
    });
    assert.strictEqual(command.commandId, "command:idle-wake:w1:v1:a0");
    assert.strictEqual(command.messageId, "message:idle-wake:w1:v1:a0");
    assert.strictEqual(command.text, IDLE_WAKE_DEFAULT_PROMPT);
    assert.deepStrictEqual(command.dispatchMode, { type: "start_immediately" });
    const retry = idleWakeCommand({ wakeId: "w1", version: 3, attempt: 2, threadId, prompt: "hi" });
    assert.strictEqual(retry.text, "hi");
    assert.strictEqual(retry.commandId, "command:idle-wake:w1:v3:a2");
    assert.strictEqual(retry.messageId, "message:idle-wake:w1:v3:a2");
  });
});

describe("IdleWake", () => {
  it.effect("wakes due idle threads once, and drops wakes whose guard is gone", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(startMs);
      const world = yield* makeWorld();
      world.files.add("/guards/present");
      const guarded = yield* seedThread("guarded");
      const unguarded = yield* seedThread("unguarded");
      const gone = yield* seedThread("gone");
      const later = yield* seedThread("later");
      yield* Effect.gen(function* () {
        const first = yield* schedule({
          threadId: guarded,
          wakeAt: iso(1),
          guardPath: "/guards/present",
          prompt: "Read the new message.",
        });
        assert.isFalse(first.coalesced);
        assert.strictEqual(first.wakeAt, iso(1));
        yield* schedule({ threadId: unguarded, wakeAt: iso(1) });
        yield* schedule({ threadId: gone, wakeAt: iso(1), guardPath: "/guards/gone" });
        yield* schedule({ threadId: later, wakeAt: iso(60) });

        yield* TestClock.adjust("30 seconds");
        assert.deepStrictEqual(world.dispatched, [], "nothing is due yet");

        yield* TestClock.adjust("1 minute");
        assert.deepStrictEqual(dispatchedTo(world.dispatched), [guarded, unguarded]);
        const guardedWake = world.dispatched.find((command) => command.threadId === guarded)!;
        assert.strictEqual(guardedWake.commandId, `command:idle-wake:${first.wakeId}:v1:a0`);
        assert.strictEqual(guardedWake.messageId, `message:idle-wake:${first.wakeId}:v1:a0`);
        assert.strictEqual(guardedWake.text, "Read the new message.");
        assert.strictEqual(
          world.dispatched.find((command) => command.threadId === unguarded)!.text,
          IDLE_WAKE_DEFAULT_PROMPT,
        );
        assert.deepStrictEqual(yield* pendingRows, [later], "woken and dropped rows are gone");

        yield* TestClock.adjust("10 minutes");
        assert.lengthOf(world.dispatched, 2, "a resolved wake never fires again");
        yield* TestClock.adjust("1 hour");
        assert.deepStrictEqual(dispatchedTo(world.dispatched), [guarded, later, unguarded]);
        assert.deepStrictEqual(yield* pendingRows, []);
      }).pipe(Effect.provide(layerWorker.pipe(Layer.provideMerge(world.layerWorld))));
    }).pipe(Effect.provide(layerIdleWake.pipe(Layer.provideMerge(layerDatabase)))),
  );

  it.effect(
    "keeps a wake for a busy thread and reads its guard again once the thread is idle",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(startMs);
        const world = yield* makeWorld();
        world.files.add("/guards/kept").add("/guards/removed");
        const kept = yield* seedThread("kept", { run: "running" });
        const removed = yield* seedThread("removed", { run: "running" });
        const queued = yield* seedThread("queued", { run: "queued" });
        yield* Effect.gen(function* () {
          yield* schedule({ threadId: kept, wakeAt: iso(0), guardPath: "/guards/kept" });
          yield* schedule({ threadId: removed, wakeAt: iso(0), guardPath: "/guards/removed" });
          yield* schedule({ threadId: queued, wakeAt: iso(0) });

          yield* TestClock.adjust("5 minutes");
          assert.deepStrictEqual(world.dispatched, [], "no wake reaches a busy thread");
          assert.deepStrictEqual(yield* pendingRows, [kept, queued, removed]);

          world.files.delete("/guards/removed");
          yield* finishRun(kept);
          yield* finishRun(removed);
          yield* TestClock.adjust("1 minute");
          assert.deepStrictEqual(dispatchedTo(world.dispatched), [kept]);
          assert.deepStrictEqual(yield* pendingRows, [queued], "the gone guard dropped its wake");
        }).pipe(Effect.provide(layerWorker.pipe(Layer.provideMerge(world.layerWorld))));
      }).pipe(Effect.provide(layerIdleWake.pipe(Layer.provideMerge(layerDatabase)))),
  );

  it.effect(
    "never wakes a missing, deleted, archived, settled, asking, snoozed or disabled thread",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(startMs);
        const world = yield* makeWorld();
        const archived = yield* seedThread("archived", { archivedAt: at(0) });
        const settled = yield* seedThread("settled", { settledOverride: "settled" });
        const asking = yield* seedThread("asking", { pendingRequest: true });
        const snoozed = yield* seedThread("snoozed", { snoozedUntil: at(30) });
        const disabled = yield* seedThread("disabled", {
          instanceId: ProviderInstanceId.make("retiredProvider"),
        });
        const deleted = yield* seedThread("deleted");
        yield* Effect.gen(function* () {
          for (const threadId of [archived, settled, asking, snoozed, disabled, deleted]) {
            yield* schedule({ threadId, wakeAt: iso(0) });
          }
          // The thread goes away after its wake was scheduled.
          const sql = yield* SqlClient.SqlClient;
          yield* sql`UPDATE orchestration_v2_projection_threads SET deleted_at = ${iso(0)}
          WHERE thread_id = ${deleted}`;
          yield* sql`INSERT INTO fork_idle_wakes (wake_id, thread_id, wake_at_ms, created_at_ms)
          VALUES ('orphan', 'thread:missing', ${startMs}, ${startMs})`;

          yield* TestClock.adjust("10 minutes");
          assert.deepStrictEqual(world.dispatched, []);
          assert.deepStrictEqual(
            yield* pendingRows,
            [asking, disabled, snoozed],
            "a thread that may take the wake later keeps it",
          );
          yield* TestClock.adjust("30 minutes");
          assert.deepStrictEqual(dispatchedTo(world.dispatched), [snoozed], "the snooze ended");
          assert.deepStrictEqual(yield* pendingRows, [asking, disabled]);
        }).pipe(Effect.provide(layerWorker.pipe(Layer.provideMerge(world.layerWorld))));
      }).pipe(Effect.provide(layerIdleWake.pipe(Layer.provideMerge(layerDatabase)))),
  );

  it.effect("coalesces wakes with one dedupKey and keeps the earlier time", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(startMs);
      const world = yield* makeWorld();
      const threadId = yield* seedThread("dedup");
      const other = yield* seedThread("other");
      yield* Effect.gen(function* () {
        const first = yield* schedule({
          threadId,
          wakeAt: iso(10),
          dedupKey: "inbox",
          guardPath: "/guards/old",
          prompt: "old",
        });
        const later = yield* schedule({
          threadId,
          wakeAt: iso(20),
          dedupKey: "inbox",
          guardPath: "/guards/new",
        });
        assert.deepStrictEqual(later, {
          wakeId: first.wakeId,
          threadId,
          wakeAt: iso(10),
          coalesced: true,
        });
        const earlier = yield* schedule({ threadId, wakeAt: iso(5), dedupKey: "inbox" });
        assert.strictEqual(earlier.wakeId, first.wakeId);
        assert.strictEqual(earlier.wakeAt, iso(5));
        // Another key, no key, or another thread add their own wakes.
        const otherKey = yield* schedule({ threadId, wakeAt: iso(5), dedupKey: "mail" });
        const noKey = yield* schedule({ threadId, wakeAt: iso(5) });
        const otherThread = yield* schedule({ threadId: other, wakeAt: iso(5), dedupKey: "inbox" });
        assert.strictEqual(
          new Set([first.wakeId, otherKey.wakeId, noKey.wakeId, otherThread.wakeId]).size,
          4,
        );
        assert.isFalse(otherThread.coalesced);
        const sql = yield* SqlClient.SqlClient;
        const [row] = yield* sql<{ readonly guard_path: string | null; readonly prompt: null }>`
          SELECT guard_path, prompt FROM fork_idle_wakes WHERE wake_id = ${first.wakeId}`;
        assert.deepStrictEqual(row, { guard_path: null, prompt: null }, "the last call's fields");
      }).pipe(Effect.provide(layerWorker.pipe(Layer.provideMerge(world.layerWorld))));
    }).pipe(Effect.provide(layerIdleWake.pipe(Layer.provideMerge(layerDatabase)))),
  );

  it.effect("retries a refused dispatch under new ids until the orchestrator takes it", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(startMs);
      const world = yield* makeWorld();
      const threadId = yield* seedThread("refused");
      yield* Effect.gen(function* () {
        const { wakeId } = yield* schedule({ threadId, wakeAt: iso(0) });
        world.failNextDispatch("refused");
        world.failNextDispatch("refused");
        yield* TestClock.adjust("5 seconds");
        assert.deepStrictEqual(world.dispatched, []);
        assert.deepStrictEqual(yield* pendingRows, [threadId]);
        yield* TestClock.adjust("1 minute");
        const base = `command:idle-wake:${wakeId}:v1`;
        assert.deepStrictEqual(world.seen, [`${base}:a0`, `${base}:a1`, `${base}:a2`]);
        assert.deepStrictEqual(
          world.dispatched.map((command) => command.messageId),
          [`message:idle-wake:${wakeId}:v1:a2`],
        );
        assert.deepStrictEqual(yield* pendingRows, []);
      }).pipe(Effect.provide(layerWorker.pipe(Layer.provideMerge(world.layerWorld))));
    }).pipe(Effect.provide(layerIdleWake.pipe(Layer.provideMerge(layerDatabase)))),
  );

  it.effect("retries a dispatch with an unknown outcome under the same ids", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(startMs);
      const world = yield* makeWorld();
      const threadId = yield* seedThread("lost");
      yield* Effect.gen(function* () {
        const { wakeId } = yield* schedule({ threadId, wakeAt: iso(0) });
        world.failNextDispatch("unknown");
        yield* TestClock.adjust("5 seconds");
        assert.deepStrictEqual(yield* pendingRows, [threadId]);
        yield* TestClock.adjust("1 minute");
        const id = `command:idle-wake:${wakeId}:v1:a0`;
        assert.deepStrictEqual(world.seen, [id, id], "the retry replays the receipt");
        assert.lengthOf(world.dispatched, 1, "the thread is woken once");
        assert.deepStrictEqual(yield* pendingRows, []);
      }).pipe(Effect.provide(layerWorker.pipe(Layer.provideMerge(world.layerWorld))));
    }).pipe(Effect.provide(layerIdleWake.pipe(Layer.provideMerge(layerDatabase)))),
  );

  it.effect("sends a wake coalesced after an unknown outcome under new ids", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(startMs);
      const world = yield* makeWorld();
      const threadId = yield* seedThread("lost-then-coalesced");
      yield* Effect.gen(function* () {
        const request = { threadId, wakeAt: iso(0), dedupKey: "inbox" };
        const { wakeId } = yield* schedule({ ...request, prompt: "old" });
        world.failNextDispatch("unknown");
        yield* TestClock.adjust("5 seconds");
        assert.deepStrictEqual(yield* pendingRows, [threadId]);
        // A newer request arrives before the retry.
        const again = yield* schedule({ ...request, prompt: "new" });
        assert.isTrue(again.coalesced);
        yield* TestClock.adjust("1 minute");
        const base = `command:idle-wake:${wakeId}`;
        assert.deepStrictEqual(world.seen, [`${base}:v1:a0`, `${base}:v2:a0`]);
        assert.deepStrictEqual(
          world.dispatched.map((command) => command.text),
          ["old", "new"],
          "the newer request wakes the thread instead of replaying the first send",
        );
        assert.deepStrictEqual(yield* pendingRows, []);
      }).pipe(Effect.provide(layerWorker.pipe(Layer.provideMerge(world.layerWorld))));
    }).pipe(Effect.provide(layerIdleWake.pipe(Layer.provideMerge(layerDatabase)))),
  );

  it.effect("holds a wake on a usage limit until its reset, or while the reset is unknown", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(startMs);
      const world = yield* makeWorld();
      const known = yield* seedThread("limit-known", { usageLimitResetAt: at(30) });
      const unknown = yield* seedThread("limit-unknown", { usageLimitResetAt: null });
      yield* Effect.gen(function* () {
        yield* schedule({ threadId: known, wakeAt: iso(0) });
        yield* schedule({ threadId: unknown, wakeAt: iso(0) });
        yield* TestClock.adjust("10 minutes");
        assert.deepStrictEqual(world.dispatched, []);
        assert.deepStrictEqual(yield* pendingRows, [known, unknown]);
        yield* TestClock.adjust("30 minutes");
        assert.deepStrictEqual(dispatchedTo(world.dispatched), [known], "the reset passed");
        assert.deepStrictEqual(yield* pendingRows, [unknown], "an unknown reset keeps the wake");
      }).pipe(Effect.provide(layerWorker.pipe(Layer.provideMerge(world.layerWorld))));
    }).pipe(Effect.provide(layerIdleWake.pipe(Layer.provideMerge(layerDatabase)))),
  );

  it.effect("wakes a thread once per sweep and reads its next wake's guard after that turn", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(startMs);
      const world = yield* makeWorld();
      world.files.add("/guards/a").add("/guards/b");
      const threadId = yield* seedThread("twice");
      yield* Effect.gen(function* () {
        for (const key of ["a", "b"]) {
          yield* schedule({
            threadId,
            wakeAt: iso(0),
            dedupKey: key,
            guardPath: `/guards/${key}`,
            prompt: key,
          });
        }
        yield* TestClock.adjust("5 seconds");
        assert.lengthOf(world.dispatched, 1, "the second wake waits for the first one's turn");
        assert.lengthOf(yield* pendingRows, 1);
        // That turn handles what the other wake was for.
        world.files.delete(world.dispatched[0]!.text === "a" ? "/guards/b" : "/guards/a");
        yield* TestClock.adjust("1 minute");
        assert.lengthOf(world.dispatched, 1);
        assert.deepStrictEqual(yield* pendingRows, [], "the gone guard dropped the second wake");
      }).pipe(Effect.provide(layerWorker.pipe(Layer.provideMerge(world.layerWorld))));
    }).pipe(Effect.provide(layerIdleWake.pipe(Layer.provideMerge(layerDatabase)))),
  );

  it.effect("keeps a wake that a schedule coalesced into while the sweep held it", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(startMs);
      const sent = yield* seedThread("sent");
      const dropped = yield* seedThread("dropped");
      const idleWake = yield* IdleWake;
      const reschedule = (threadId: ThreadId, guardPath: string) =>
        idleWake.schedule({ threadId, wakeAt: iso(0), dedupKey: "inbox", guardPath });
      const first = yield* reschedule(sent, "/guards/sent");
      yield* reschedule(dropped, "/guards/old");
      const dispatched: Array<MessageDispatch> = [];
      const io = {
        // A new request for each wake arrives while the sweep reads its guard or sends it.
        dispatch: (command: MessageDispatch) =>
          Effect.gen(function* () {
            if (dispatched.length === 0) yield* Effect.orDie(reschedule(sent, "/guards/sent"));
            dispatched.push(command);
            return { kind: "sent" } as const;
          }),
        providerEnabled: () => Effect.succeed(true),
        guard: (path: string) =>
          path === "/guards/old"
            ? reschedule(dropped, "/guards/new").pipe(Effect.orDie, Effect.as("missing" as const))
            : Effect.succeed("present" as const),
      };
      yield* idleWake.sweep(io);
      assert.deepStrictEqual(dispatchedTo(dispatched), [sent]);
      assert.deepStrictEqual(yield* pendingRows, [dropped, sent], "both newer requests stay");

      yield* idleWake.sweep(io);
      assert.deepStrictEqual(dispatchedTo(dispatched), [dropped, sent, sent]);
      assert.deepStrictEqual(
        dispatched
          .filter((command) => command.threadId === sent)
          .map((command) => command.commandId),
        [`command:idle-wake:${first.wakeId}:v1:a0`, `command:idle-wake:${first.wakeId}:v2:a0`],
        "the newer request is a new wake, not a replay of the one already sent",
      );
      assert.deepStrictEqual(yield* pendingRows, []);
    }).pipe(Effect.provide(layerIdleWake.pipe(Layer.provideMerge(layerDatabase)))),
  );

  it.effect("refuses an unknown or deleted thread", () =>
    Effect.gen(function* () {
      const deleted = yield* seedThread("gone", { deletedAt: at(0) });
      for (const threadId of [ThreadId.make("thread:nobody"), deleted]) {
        const exit = yield* Effect.exit(schedule({ threadId, wakeAt: iso(0) }));
        assert.isTrue(Exit.isFailure(exit));
        assert.include(JSON.stringify(exit), `No thread ${threadId}.`);
      }
    }).pipe(Effect.provide(layerIdleWake.pipe(Layer.provideMerge(layerDatabase)))),
  );

  it.effect("refuses a guard path this host reads as relative", () =>
    Effect.gen(function* () {
      const threadId = yield* seedThread("windows");
      const exit = yield* Effect.exit(
        schedule({ threadId, wakeAt: iso(0), guardPath: "C:/inbox/item" }),
      );
      // Only a Windows host reads a drive path as absolute.
      const path = yield* Path.Path;
      assert.strictEqual(Exit.isSuccess(exit), path.isAbsolute("C:/inbox/item"));
    }).pipe(Effect.provide(layerIdleWake.pipe(Layer.provideMerge(layerDatabase)))),
  );

  it.effect("needs file read access to name a guard file over the WebSocket", () =>
    Effect.gen(function* () {
      const group = WsRpcGroup.omit(
        ...[...WsRpcGroup.requests.keys()].filter(
          (
            tag,
          ): tag is Exclude<
            keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
            typeof IDLE_WAKE_WS_METHODS.schedule
          > => tag !== IDLE_WAKE_WS_METHODS.schedule,
        ),
      );
      let handled = 0;
      const client = (scopes: ReadonlyArray<AuthEnvironmentScope>) =>
        RpcTest.makeClient(group).pipe(
          Effect.provide(
            Layer.mergeAll(
              group.toLayerHandler(IDLE_WAKE_WS_METHODS.schedule, (input) =>
                Effect.sync(() => {
                  handled++;
                  return {
                    wakeId: "w",
                    threadId: input.threadId,
                    wakeAt: input.wakeAt,
                    coalesced: false,
                  };
                }),
              ),
              RpcAuthorization.layer(scopes),
            ),
          ),
        );
      const input = { threadId: ThreadId.make("thread:a"), wakeAt: iso(0) };
      const guarded = { ...input, guardPath: "/etc/hostname" };
      const operator = yield* client([AuthOrchestrationOperateScope]);
      yield* operator[IDLE_WAKE_WS_METHODS.schedule](input);
      expect(
        yield* operator[IDLE_WAKE_WS_METHODS.schedule](guarded).pipe(Effect.flip),
      ).toMatchObject({ requiredPermission: AuthFilesystemReadScope });
      const reader = yield* client([AuthFilesystemReadScope]);
      expect(yield* reader[IDLE_WAKE_WS_METHODS.schedule](guarded).pipe(Effect.flip)).toMatchObject(
        { requiredPermission: AuthOrchestrationOperateScope },
      );
      const both = yield* client([AuthOrchestrationOperateScope, AuthFilesystemReadScope]);
      yield* both[IDLE_WAKE_WS_METHODS.schedule](guarded);
      assert.strictEqual(handled, 2);
    }),
  );

  it.effect("without the layer, scheduling is refused", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        schedule({ threadId: ThreadId.make("thread:a"), wakeAt: iso(0) }),
      );
      assert.isTrue(Exit.isFailure(exit));
    }),
  );

  it.live("keeps pending wakes across a restart and checks a real guard file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "idle-wake-" });
      const dbPath = path.join(dir, "state.sqlite");
      const guardPath = path.join(dir, "guard");
      const missingPath = path.join(dir, "missing");
      yield* fs.writeFileString(guardPath, "");
      const layerFileDatabase = ProjectionStore.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(SqlitePersistence.layerFromPath(dbPath), NodeCrypto.layer),
        ),
      );
      const past = DateTime.formatIso(DateTime.subtract(yield* DateTime.now, { minutes: 1 }));
      const scheduled = yield* Effect.gen(function* () {
        const present = yield* seedThread("present");
        const missing = yield* seedThread("missing");
        yield* schedule({ threadId: present, wakeAt: past, guardPath });
        yield* schedule({ threadId: missing, wakeAt: past, guardPath: missingPath });
        return { present, missing };
      }).pipe(
        Effect.provide(layerIdleWake.pipe(Layer.provideMerge(layerFileDatabase))),
        Effect.scoped,
      );

      // A new server on the same database file.
      const dispatched: Array<MessageDispatch> = [];
      yield* Effect.gen(function* () {
        assert.deepStrictEqual(yield* pendingRows, [scheduled.missing, scheduled.present]);
        const idleWake = yield* IdleWake;
        yield* idleWake.sweep({
          dispatch: (command) =>
            Effect.sync(() => dispatched.push(command)).pipe(Effect.as({ kind: "sent" as const })),
          providerEnabled: () => Effect.succeed(true),
          guard: (path) =>
            fs.exists(path).pipe(
              Effect.map((exists): "present" | "missing" => (exists ? "present" : "missing")),
              Effect.orDie,
            ),
        });
        assert.deepStrictEqual(dispatchedTo(dispatched), [scheduled.present]);
        assert.deepStrictEqual(yield* pendingRows, []);
      }).pipe(
        Effect.provide(layerIdleWake.pipe(Layer.provideMerge(layerFileDatabase))),
        Effect.scoped,
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.effect(
    "does not dispatch a stale version when a coalescing schedule lands during async checks (#412)",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(startMs);
        const duringGuard = yield* seedThread("coalesce-guard");
        const duringProvider = yield* seedThread("coalesce-provider");
        const becameBusy = yield* seedThread("became-busy");
        const idleWake = yield* IdleWake;
        const firstGuard = yield* idleWake.schedule({
          threadId: duringGuard,
          wakeAt: iso(0),
          dedupKey: "inbox",
          guardPath: "/guards/v1",
          prompt: "v1-guard",
        });
        const firstProvider = yield* idleWake.schedule({
          threadId: duringProvider,
          wakeAt: iso(0),
          dedupKey: "inbox",
          guardPath: "/guards/p1",
          prompt: "v1-provider",
        });
        yield* idleWake.schedule({
          threadId: becameBusy,
          wakeAt: iso(0),
          guardPath: "/guards/busy",
          prompt: "busy-prompt",
        });

        const store = yield* ProjectionStore.ProjectionStoreV2;
        let coalescedGuard = false;
        let coalescedProvider = false;
        let startedBusyRun = false;
        const dispatched: Array<MessageDispatch> = [];
        const io = {
          dispatch: (command: MessageDispatch) =>
            Effect.sync(() => dispatched.push(command)).pipe(Effect.as({ kind: "sent" as const })),
          providerEnabled: () =>
            Effect.gen(function* () {
              if (!coalescedProvider) {
                coalescedProvider = true;
                yield* Effect.orDie(
                  idleWake.schedule({
                    threadId: duringProvider,
                    wakeAt: iso(0),
                    dedupKey: "inbox",
                    guardPath: "/guards/p2",
                    prompt: "v2-provider",
                  }),
                );
              }
              return true;
            }),
          guard: (path: string) =>
            Effect.gen(function* () {
              if (path === "/guards/v1" && !coalescedGuard) {
                coalescedGuard = true;
                yield* idleWake.schedule({
                  threadId: duringGuard,
                  wakeAt: iso(0),
                  dedupKey: "inbox",
                  guardPath: "/guards/v2",
                  prompt: "v2-guard",
                });
              }
              if (path === "/guards/busy" && !startedBusyRun) {
                startedBusyRun = true;
                yield* store.apply(runEvent(becameBusy, 1, "running"));
              }
              return "present" as const;
            }).pipe(Effect.orDie),
        };

        yield* idleWake.sweep(io);
        assert.deepStrictEqual(
          dispatched,
          [],
          "neither superseded version nor newly busy thread dispatches in the first sweep",
        );
        assert.deepStrictEqual(yield* pendingRows, [becameBusy, duringGuard, duringProvider]);

        yield* idleWake.sweep(io);
        assert.deepStrictEqual(dispatchedTo(dispatched), [duringGuard, duringProvider]);
        assert.deepStrictEqual(
          dispatched.map((command) => [command.commandId, command.text]).toSorted(),
          [
            [`command:idle-wake:${firstGuard.wakeId}:v2:a0`, "v2-guard"],
            [`command:idle-wake:${firstProvider.wakeId}:v2:a0`, "v2-provider"],
          ].toSorted(),
        );
        assert.deepStrictEqual(yield* pendingRows, [becameBusy]);
      }).pipe(Effect.provide(layerIdleWake.pipe(Layer.provideMerge(layerDatabase)))),
  );

  it.effect("keeps a wake pending on busy refusal and rechecks guard after the turn (#413)", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(startMs);
      const world = yield* makeWorld();
      world.files.add("/guards/busy-drop").add("/guards/busy-keep");
      const dropped = yield* seedThread("busy-drop");
      const kept = yield* seedThread("busy-keep");
      yield* Effect.gen(function* () {
        const droppedSchedule = yield* schedule({
          threadId: dropped,
          wakeAt: iso(0),
          guardPath: "/guards/busy-drop",
        });
        const keptSchedule = yield* schedule({
          threadId: kept,
          wakeAt: iso(0),
          guardPath: "/guards/busy-keep",
        });
        world.failNextDispatch("busy");
        world.failNextDispatch("busy");
        yield* TestClock.adjust("5 seconds");
        assert.deepStrictEqual(world.dispatched, []);
        assert.deepStrictEqual(yield* pendingRows, [dropped, kept]);

        // Intervening user turn drained the first thread's inbox and left the second's intact.
        world.files.delete("/guards/busy-drop");
        yield* TestClock.adjust("35 seconds");
        assert.deepStrictEqual(dispatchedTo(world.dispatched), [kept]);
        assert.strictEqual(
          world.dispatched[0]!.commandId,
          `command:idle-wake:${keptSchedule.wakeId}:v1:a0`,
          "busy refusal writes no receipt and keeps attempt at a0",
        );
        assert.notInclude(
          world.dispatched.map((command) => command.commandId),
          `command:idle-wake:${droppedSchedule.wakeId}:v1:a0`,
        );
        assert.deepStrictEqual(yield* pendingRows, []);
      }).pipe(Effect.provide(layerWorker.pipe(Layer.provideMerge(world.layerWorld))));
    }).pipe(Effect.provide(layerIdleWake.pipe(Layer.provideMerge(layerDatabase)))),
  );

  it.effect("rounds sub-millisecond wakeAt timestamps up instead of firing early (#414)", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(startMs);
      const threadId = yield* seedThread("sub-ms");
      const idleWake = yield* IdleWake;
      const result = yield* idleWake.schedule({
        threadId,
        wakeAt: "2026-11-16T00:00:00.0001Z",
      });
      assert.strictEqual(result.wakeAt, "2026-11-16T00:00:00.001Z");
      const dispatched: Array<MessageDispatch> = [];
      const io = {
        dispatch: (command: MessageDispatch) =>
          Effect.sync(() => dispatched.push(command)).pipe(Effect.as({ kind: "sent" as const })),
        providerEnabled: () => Effect.succeed(true),
        guard: () => Effect.succeed("present" as const),
      };

      yield* idleWake.sweep(io);
      assert.deepStrictEqual(dispatched, [], "not eligible at truncated startMs");

      yield* TestClock.adjust("1 millis");
      yield* idleWake.sweep(io);
      assert.deepStrictEqual(dispatchedTo(dispatched), [threadId]);
    }).pipe(Effect.provide(layerIdleWake.pipe(Layer.provideMerge(layerDatabase)))),
  );

  it.effect(
    "re-arms guarded wakes on failed/interrupted/cancelled/rolled_back runs up to MAX_WAKE_RETRIES",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(startMs);
        const world = yield* makeWorld({ createRuns: true });
        world.files.add("/guards/retry");
        const threadId = yield* seedThread("retry");
        yield* Effect.gen(function* () {
          const { wakeId } = yield* schedule({
            threadId,
            wakeAt: iso(0),
            guardPath: "/guards/retry",
            prompt: "Check inbox.",
          });
          yield* TestClock.adjust("5 seconds");
          assert.lengthOf(world.dispatched, 1);

          const statuses: ReadonlyArray<OrchestrationV2Run["status"]> = [
            "failed",
            "interrupted",
            "cancelled",
            "rolled_back",
          ];
          for (let i = 0; i < MAX_WAKE_RETRIES; i++) {
            yield* world.endCreatedRun(i, statuses[i]!);
            yield* TestClock.adjust("5 seconds");
            assert.lengthOf(
              world.dispatched,
              i + 1,
              `retry ${i + 1} waits for its ${IDLE_WAKE_RETRY_BACKOFF_MS[i]}ms backoff`,
            );
            yield* TestClock.adjust(`${IDLE_WAKE_RETRY_BACKOFF_MS[i]!} millis`);
            assert.lengthOf(world.dispatched, i + 2, `retry ${i + 1} dispatched`);
          }

          // The final retry (attempt 3) failing must not re-arm a fourth retry.
          yield* world.endCreatedRun(MAX_WAKE_RETRIES, statuses[MAX_WAKE_RETRIES]!);
          yield* TestClock.adjust("5 minutes");
          assert.lengthOf(world.dispatched, MAX_WAKE_RETRIES + 1);
          assert.deepStrictEqual(
            world.dispatched.map((command) => command.commandId),
            [
              `command:idle-wake:${wakeId}:v1:a0`,
              `command:idle-wake:${wakeId}:v1:a1`,
              `command:idle-wake:${wakeId}:v1:a2`,
              `command:idle-wake:${wakeId}:v1:a3`,
            ],
          );
          assert.deepStrictEqual(yield* pendingRows, []);
        }).pipe(Effect.provide(layerWorker.pipe(Layer.provideMerge(world.layerWorld))));
      }).pipe(Effect.provide(layerIdleWake.pipe(Layer.provideMerge(layerDatabase)))),
  );

  it.effect("keeps completed guarded wakes and failed unguarded wakes one-shot", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(startMs);
      const world = yield* makeWorld({ createRuns: true });
      world.files.add("/guards/completed").add("/guards/gone-after-fail");
      const completed = yield* seedThread("completed");
      const unguarded = yield* seedThread("unguarded-fail");
      const goneAfterFail = yield* seedThread("gone-after-fail");
      yield* Effect.gen(function* () {
        yield* schedule({ threadId: completed, wakeAt: iso(0), guardPath: "/guards/completed" });
        yield* schedule({ threadId: unguarded, wakeAt: iso(0) });
        yield* schedule({
          threadId: goneAfterFail,
          wakeAt: iso(0),
          guardPath: "/guards/gone-after-fail",
        });

        yield* TestClock.adjust("5 seconds");
        assert.deepStrictEqual(dispatchedTo(world.dispatched), [
          completed,
          goneAfterFail,
          unguarded,
        ]);

        const indexOf = (id: ThreadId) =>
          world.createdRuns.findIndex((entry) => entry.threadId === id);
        world.files.delete("/guards/gone-after-fail");
        yield* world.endCreatedRun(indexOf(completed), "completed");
        yield* world.endCreatedRun(indexOf(unguarded), "failed");
        yield* world.endCreatedRun(indexOf(goneAfterFail), "failed");

        yield* TestClock.adjust("5 minutes");
        assert.lengthOf(world.dispatched, 3, "none of the three wakes re-arms");
        assert.deepStrictEqual(yield* pendingRows, []);
      }).pipe(Effect.provide(layerWorker.pipe(Layer.provideMerge(world.layerWorld))));
    }).pipe(Effect.provide(layerIdleWake.pipe(Layer.provideMerge(layerDatabase)))),
  );

  it.effect("preserves a newer dedupKey wake when an earlier guarded wake run fails", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(startMs);
      const world = yield* makeWorld({ createRuns: true });
      world.files.add("/guards/old").add("/guards/new");
      const threadId = yield* seedThread("dedup-rearm");
      yield* Effect.gen(function* () {
        yield* schedule({
          threadId,
          wakeAt: iso(0),
          dedupKey: "inbox",
          guardPath: "/guards/old",
          prompt: "old",
        });
        yield* TestClock.adjust("5 seconds");
        assert.lengthOf(world.dispatched, 1);

        // While the first wake's run is live, a new schedule lands under the same dedupKey.
        yield* schedule({
          threadId,
          wakeAt: iso(1),
          dedupKey: "inbox",
          guardPath: "/guards/new",
          prompt: "new",
        });
        yield* world.endCreatedRun(0, "failed");

        yield* TestClock.adjust("2 minutes");
        assert.deepStrictEqual(
          world.dispatched.map((command) => command.text),
          ["old", "new"],
          "re-arming the failed wake does not overwrite or duplicate the newer wake",
        );
      }).pipe(Effect.provide(layerWorker.pipe(Layer.provideMerge(world.layerWorld))));
    }).pipe(Effect.provide(layerIdleWake.pipe(Layer.provideMerge(layerDatabase)))),
  );

  it.effect("invalidates due on run end so waiting wakes do not lag up to 30 seconds", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(startMs);
      const world = yield* makeWorld();
      world.files.add("/guards/fast");
      const threadId = yield* seedThread("fast-run-end", { run: "running" });
      yield* Effect.gen(function* () {
        yield* schedule({ threadId, wakeAt: iso(0), guardPath: "/guards/fast" });
        yield* TestClock.adjust("5 seconds");
        assert.deepStrictEqual(world.dispatched, [], "blocked while run is live");

        // Run finishes immediately; domain event invalidates due so the next 5s tick wakes it.
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const done = runEvent(threadId, 1, "completed", "run.updated");
        yield* store.apply(done).pipe(Effect.orDie);
        yield* world.emitEvent(done);

        yield* TestClock.adjust("5 seconds");
        assert.deepStrictEqual(
          dispatchedTo(world.dispatched),
          [threadId],
          "woken at +10s instead of waiting IDLE_WAKE_RECHECK_MS (30s)",
        );
      }).pipe(Effect.provide(layerWorker.pipe(Layer.provideMerge(world.layerWorld))));
    }).pipe(Effect.provide(layerIdleWake.pipe(Layer.provideMerge(layerDatabase)))),
  );

  it.effect("upgrades an existing fork_idle_wakes table lacking retry_count", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const threadId = yield* seedThread("legacy-table");
      yield* sql`CREATE TABLE fork_idle_wakes (
        wake_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        dedup_key TEXT,
        wake_at_ms INTEGER NOT NULL,
        guard_path TEXT,
        prompt TEXT,
        created_at_ms INTEGER NOT NULL,
        version INTEGER NOT NULL DEFAULT 1,
        attempt INTEGER NOT NULL DEFAULT 0
      )`;
      yield* sql`INSERT INTO fork_idle_wakes
        (wake_id, thread_id, wake_at_ms, created_at_ms)
        VALUES ('legacy-1', ${threadId}, ${startMs}, ${startMs})`;
      yield* Effect.gen(function* () {
        yield* TestClock.setTime(startMs);
        const idleWake = yield* IdleWake;
        const dispatched: Array<MessageDispatch> = [];
        yield* idleWake.sweep({
          dispatch: (command) =>
            Effect.sync(() => dispatched.push(command)).pipe(Effect.as({ kind: "sent" as const })),
          providerEnabled: () => Effect.succeed(true),
          guard: () => Effect.succeed("present" as const),
        });
        assert.deepStrictEqual(dispatchedTo(dispatched), [threadId]);
        assert.deepStrictEqual(yield* pendingRows, []);
      }).pipe(Effect.provide(layerIdleWake));
    }).pipe(Effect.provide(layerDatabase)),
  );

  it.live("re-arms a guarded wake whose run failed across a server restart", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "idle-wake-restart-" });
      const dbPath = path.join(dir, "state.sqlite");
      const guardPath = path.join(dir, "guard");
      yield* fs.writeFileString(guardPath, "");
      const layerFileDatabase = ProjectionStore.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(SqlitePersistence.layerFromPath(dbPath), NodeCrypto.layer),
        ),
      );
      const past = DateTime.formatIso(DateTime.subtract(yield* DateTime.now, { minutes: 1 }));
      const threadId = yield* Effect.gen(function* () {
        const id = yield* seedThread("restart-retry");
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const idleWake = yield* IdleWake;
        yield* idleWake.schedule({ threadId: id, wakeAt: past, guardPath });
        yield* idleWake.sweep({
          dispatch: () =>
            store
              .apply(runEvent(id, 1, "running", "run.created"))
              .pipe(
                Effect.orDie,
                Effect.as({ kind: "sent" as const, runId: RunId.make(`run:${id}:1`) }),
              ),
          providerEnabled: () => Effect.succeed(true),
          guard: () => Effect.succeed("present" as const),
        });
        // Run interrupts before or during restart recovery.
        yield* store.apply(runEvent(id, 1, "interrupted", "run.updated")).pipe(Effect.orDie);
        return id;
      }).pipe(
        Effect.provide(layerIdleWake.pipe(Layer.provideMerge(layerFileDatabase))),
        Effect.scoped,
      );

      // Fresh server on the same database reconciles the failed inflight wake and re-arms it.
      yield* Effect.gen(function* () {
        const idleWake = yield* IdleWake;
        yield* idleWake.sweep({
          dispatch: () => Effect.die("re-armed wake waits for backoff first"),
          providerEnabled: () => Effect.succeed(true),
          guard: (p) =>
            fs.exists(p).pipe(
              Effect.map((exists): "present" | "missing" => (exists ? "present" : "missing")),
              Effect.orDie,
            ),
        });
        assert.deepStrictEqual(yield* pendingRows, [threadId]);
      }).pipe(
        Effect.provide(layerIdleWake.pipe(Layer.provideMerge(layerFileDatabase))),
        Effect.scoped,
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );
});

describe("decideIdleWakeInflight", () => {
  const baseInflight: IdleWakeInflightFacts = {
    runStatus: "failed",
    wakeAtMs: 1_000,
    retryCount: 0,
    guard: "present",
    thread: { deleted: false, archived: false, settled: false },
    nowMs: 2_000,
  };

  it("drops completed and missing runs and watches live runs", () => {
    assert.deepStrictEqual(decideIdleWakeInflight({ ...baseInflight, runStatus: "completed" }), {
      kind: "drop",
      reason: "completed",
    });
    assert.deepStrictEqual(decideIdleWakeInflight({ ...baseInflight, runStatus: undefined }), {
      kind: "drop",
      reason: "run_missing",
    });
    for (const status of ["preparing", "starting", "running", "waiting", "queued"] as const) {
      assert.deepStrictEqual(decideIdleWakeInflight({ ...baseInflight, runStatus: status }), {
        kind: "watch",
        recheckAtMs: 2_000 + IDLE_WAKE_RECHECK_MS,
      });
    }
  });

  it("re-arms failed, interrupted, cancelled and rolled_back runs with bounded backoff", () => {
    for (const status of ["failed", "interrupted", "cancelled", "rolled_back"] as const) {
      for (let retry = 0; retry < MAX_WAKE_RETRIES; retry++) {
        assert.deepStrictEqual(
          decideIdleWakeInflight({ ...baseInflight, runStatus: status, retryCount: retry }),
          {
            kind: "rearm",
            retryCount: retry + 1,
            wakeAtMs: 2_000 + IDLE_WAKE_RETRY_BACKOFF_MS[retry]!,
          },
        );
      }
    }
    assert.deepStrictEqual(
      decideIdleWakeInflight({ ...baseInflight, retryCount: MAX_WAKE_RETRIES }),
      { kind: "drop", reason: "max_retries" },
    );
  });

  it("drops when guard is missing, thread is unavailable or wake expired, and waits on unreadable guard", () => {
    assert.deepStrictEqual(decideIdleWakeInflight({ ...baseInflight, guard: "missing" }), {
      kind: "drop",
      reason: "guard_missing",
    });
    assert.deepStrictEqual(decideIdleWakeInflight({ ...baseInflight, thread: undefined }), {
      kind: "drop",
      reason: "thread_missing",
    });
    assert.deepStrictEqual(
      decideIdleWakeInflight({
        ...baseInflight,
        thread: { deleted: true, archived: false, settled: false },
      }),
      { kind: "drop", reason: "deleted" },
    );
    assert.deepStrictEqual(
      decideIdleWakeInflight({
        ...baseInflight,
        thread: { deleted: false, archived: true, settled: false },
      }),
      { kind: "drop", reason: "archived" },
    );
    assert.deepStrictEqual(
      decideIdleWakeInflight({
        ...baseInflight,
        thread: { deleted: false, archived: false, settled: true },
      }),
      { kind: "drop", reason: "settled" },
    );
    assert.deepStrictEqual(
      decideIdleWakeInflight({
        ...baseInflight,
        nowMs: 1_000 + IDLE_WAKE_EXPIRE_AFTER_MS + 1,
      }),
      { kind: "drop", reason: "expired" },
    );
    assert.deepStrictEqual(decideIdleWakeInflight({ ...baseInflight, guard: "unreadable" }), {
      kind: "wait",
      reason: "guard_unreadable",
      retryAtMs: 2_000 + IDLE_WAKE_RECHECK_MS,
    });
  });
});

describe("idleWakeDispatchRefusal", () => {
  const threadId = ThreadId.make("thread:refusal");
  const wakeCmd = idleWakeCommand({
    wakeId: "w1",
    version: 1,
    attempt: 0,
    threadId,
    prompt: null,
  });
  const baseProjection: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runs" | "turnItems" | "runtimeRequests"
  > = {
    thread: {
      id: threadId,
      projectId,
      providerInstanceId: codex,
      modelSelection: { instanceId: codex, model: "gpt-5.4" },
      worktreePath: null,
      deletedAt: null,
      archivedAt: null,
      settledOverride: null,
      snoozedUntil: null,
    } as unknown as OrchestrationV2ThreadProjection["thread"],
    runs: [],
    turnItems: [],
    runtimeRequests: [],
  };

  it("ignores non-idle-wake commands and allows idle threads", () => {
    assert.isUndefined(
      idleWakeDispatchRefusal(
        { ...wakeCmd, messageId: MessageId.make("message:user:1"), createdBy: "user" },
        { ...baseProjection, runs: [{ status: "running" } as OrchestrationV2Run] },
        startMs,
      ),
    );
    assert.isUndefined(idleWakeDispatchRefusal(wakeCmd, baseProjection, startMs));
  });

  it("refuses busy, queued, asking, snoozed, archived, deleted, settled and missing-worktree threads", () => {
    assert.strictEqual(
      idleWakeDispatchRefusal(
        wakeCmd,
        { ...baseProjection, runs: [{ status: "running" } as OrchestrationV2Run] },
        startMs,
      ),
      "live_run",
    );
    assert.strictEqual(
      idleWakeDispatchRefusal(
        wakeCmd,
        { ...baseProjection, runs: [{ status: "queued" } as OrchestrationV2Run] },
        startMs,
      ),
      "queued_run",
    );
    assert.strictEqual(
      idleWakeDispatchRefusal(
        wakeCmd,
        {
          ...baseProjection,
          runtimeRequests: [
            { status: "pending" },
          ] as unknown as OrchestrationV2ThreadProjection["runtimeRequests"],
        },
        startMs,
      ),
      "pending_request",
    );
    assert.strictEqual(
      idleWakeDispatchRefusal(
        wakeCmd,
        {
          ...baseProjection,
          runs: [
            {
              id: RunId.make("run:wt"),
              ordinal: 1,
              status: "failed",
              startedAt: null,
              completedAt: at(0),
              workspacePreparation: { type: "worktree" },
            } as unknown as OrchestrationV2Run,
          ],
        },
        startMs,
      ),
      "worktree_missing",
    );
  });
});

const layerPlatformTest = Layer.merge(
  Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
  Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
    resolveLink: () => Effect.die("unused title link"),
  }),
);
const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-fork-idle-wake-",
});
const providerInstance: ProviderInstance = {
  instanceId: codex,
  driverKind: ProviderDriverKind.make("codex"),
  continuationIdentity: {
    driverKind: ProviderDriverKind.make("codex"),
    continuationKey: "codex:idle-wake-test",
  },
  displayName: "codex",
  enabled: true,
  snapshot: { getSnapshot: Effect.succeed({}) } as unknown as ProviderInstance["snapshot"],
  orchestrationAdapter: {
    instanceId: codex,
    driver: ProviderDriverKind.make("codex"),
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: () => Effect.die("runs here never reach a provider"),
  } as ProviderAdapter.ProviderAdapterV2["Service"],
  textGeneration: {} as ProviderInstance["textGeneration"],
};

const layerOrchestratorTest = Layer.mergeAll(
  RuntimeLayer.layer,
  RuntimeLayer.layerEventSink,
  ThreadCommandExecutor.layer,
).pipe(
  Layer.provideMerge(RuntimeLayer.layerProjectService),
  Layer.provide(
    Layer.mock(WorkspacePaths.WorkspacePaths)({
      normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
    }),
  ),
  Layer.provide(ProviderTurnStartServiceTestkit.layer),
  Layer.provide(
    Layer.mock(ProjectEnrichmentService.ProjectEnrichmentService)({
      getAvailable: () =>
        Effect.succeed({
          repositoryIdentity: null,
          faviconPath: null,
          repositoryIdentityResolved: false,
        }),
      invalidate: () => Effect.void,
    }),
  ),
  Layer.provide(McpSessionRegistryTestkit.layer),
  Layer.provide(McpProviderSessions.layer),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(
    CheckpointStore.layer.pipe(
      Layer.provide(
        VcsDriverRegistry.layer.pipe(
          Layer.provide(VcsProcess.layer),
          Layer.provide(layerServerConfig),
          Layer.provide(layerPlatformTest),
        ),
      ),
    ),
  ),
  Layer.provide(layerServerConfig),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(ModelManifest.layerTest),
  Layer.provide(
    Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
      getInstance: (instanceId) =>
        Effect.succeed(instanceId === codex ? providerInstance : undefined),
      listInstances: Effect.succeed([providerInstance]),
      listUnavailable: Effect.succeed([]),
      streamChanges: Stream.empty,
      subscribeChanges: Effect.never,
    }),
  ),
  Layer.provide(layerPlatformTest),
);

it.layer(layerOrchestratorTest)("idle wake dispatched through the orchestrator (#413)", (it) => {
  it.effect("rejects without queueing or recording a receipt when a user run is active", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const projects = yield* ProjectService.ProjectService;
      const proj = ProjectId.make("project:idle-wake-gate");
      const threadId = ThreadId.make("thread:idle-wake-gate");
      yield* projects.create({
        commandId: CommandId.make("create-project:idle-wake-gate"),
        projectId: proj,
        title: "Idle wake gate",
        workspaceRoot: "/workspace/idle-wake-gate",
      });
      yield* orchestrator.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("create-thread:idle-wake-gate"),
        threadId,
        projectId: proj,
        title: "Idle wake gate",
        modelSelection: { instanceId: codex, model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
      });

      // Intervening user turn starts before the wake reaches the orchestrator lock.
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("user-send:idle-wake-gate"),
        threadId,
        messageId: MessageId.make("user-message:idle-wake-gate"),
        text: "Hello",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });

      const wake = idleWakeCommand({
        wakeId: "w-gate",
        version: 1,
        attempt: 0,
        threadId,
        prompt: "Check inbox.",
      });
      const failure = yield* Effect.flip(orchestrator.dispatch(wake));
      assert.instanceOf(failure, Orchestrator.OrchestratorIdleWakeNotIdleError);
      assert.strictEqual(failure.reason, "live_run");

      const during = yield* orchestrator.getThreadProjection(threadId);
      assert.lengthOf(during.runs, 1, "the wake did not queue a second run");

      // Once the user run completes, the exact same wake command id succeeds (no rejected receipt).
      const userRun = during.runs[0]!;
      const now = yield* DateTime.now;
      yield* sink.write({
        events: [
          {
            id: EventId.make("event:idle-wake-gate:complete"),
            type: "run.updated",
            threadId,
            runId: userRun.id,
            providerInstanceId: codex,
            occurredAt: now,
            payload: { ...userRun, status: "completed", completedAt: now },
          },
        ],
      });

      const result = yield* orchestrator.dispatch(wake);
      const wakeRun = result.storedEvents.find((stored) => stored.event.type === "run.created");
      assert.isDefined(wakeRun);
      const after = yield* orchestrator.getThreadProjection(threadId);
      assert.lengthOf(after.runs, 2);
      assert.strictEqual(after.runs[1]!.userMessageId, wake.messageId);
    }),
  );
});
