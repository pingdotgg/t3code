import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ServerActivation } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  makeMessage,
  makeProviderSession,
  makeProviderThread,
  makeRun,
  makeThread,
  messageUpdatedEvent,
  providerThreadUpdatedEvent,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as LaunchCompletionNotices from "./LaunchCompletionNotices.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const hereEnvironmentId = EnvironmentId.make("env:here");

const makeStubAdapter = (): ProviderAdapter.ProviderAdapter["Service"] => ({
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("LaunchCompletionNotices test does not execute provider turns"),
});

const makeTestLayer = (options?: { readonly continueThreadsAfterServerUpdate?: boolean }) => {
  const layerDb = SqlitePersistence.layerMemory;
  const settings = {
    continueThreadsAfterServerUpdate: options?.continueThreadsAfterServerUpdate ?? true,
  };
  const layerSettings = ServerSettings.layerTest(settings);
  const layerCore = ProviderReplayHarness.layerWithRegistry(
    { name: "launch-completion-notices-test" },
    ProviderAdapterRegistry.layerFromAdapters([makeStubAdapter()]),
    {
      databaseLayer: layerDb,
      runEffectWorker: false,
      settings,
    },
  );
  const layerReceipts = CommandReceiptStore.layer.pipe(Layer.provide(layerDb));
  const layerThreads = Layer.fresh(ThreadManagementService.layerWithLegacyImporter).pipe(
    Layer.provide(Layer.mergeAll(layerCore, layerReceipts, layerSettings)),
  );
  const layerEnv = Layer.succeed(ServerEnvironment.ServerEnvironment, {
    getEnvironmentId: Effect.succeed(hereEnvironmentId),
    getDescriptor: Effect.die("unused"),
  });
  return Layer.mergeAll(
    layerDb,
    layerCore,
    layerReceipts,
    layerSettings,
    layerThreads,
    layerEnv,
  ).pipe(Layer.provideMerge(NodeCrypto.layer));
};

const pendingNoticeCount = Effect.fn("test.pendingNoticeCount")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly count: number }>`
    SELECT COUNT(*) AS count FROM pending_launch_notices
  `;
  return rows[0]?.count ?? 0;
});

const bootNotices = (options?: {
  readonly forwarding?: PeerForwarding.PeerForwarding["Service"];
  readonly remoteRetrySchedule?: Schedule.Schedule<unknown>;
  readonly outbox?: EffectOutbox.EffectOutboxV2["Service"];
  readonly threads?: ThreadManagementService.ThreadManagementService["Service"];
}) =>
  Effect.gen(function* () {
    const scope = yield* Scope.make();
    const withForwarding =
      options?.forwarding === undefined
        ? Layer.fresh(LaunchCompletionNotices.layer)
        : Layer.fresh(LaunchCompletionNotices.layer).pipe(
            Layer.provide(Layer.succeed(PeerForwarding.PeerForwarding, options.forwarding)),
          );
    const withRetry =
      options?.remoteRetrySchedule === undefined
        ? withForwarding
        : withForwarding.pipe(
            Layer.provide(
              Layer.succeed(
                LaunchCompletionNotices.RemoteRetrySchedule,
                options.remoteRetrySchedule,
              ),
            ),
          );
    const withOutbox =
      options?.outbox === undefined
        ? withRetry
        : withRetry.pipe(Layer.provide(Layer.succeed(EffectOutbox.EffectOutboxV2, options.outbox)));
    const layer =
      options?.threads === undefined
        ? withOutbox
        : withOutbox.pipe(
            Layer.provide(
              Layer.succeed(ThreadManagementService.ThreadManagementService, options.threads),
            ),
          );
    const context = yield* Layer.buildWithScope(layer, scope);
    return {
      notices: Context.get(context, LaunchCompletionNotices.LaunchCompletionNotices),
      shutdown: () => Scope.close(scope, Exit.void),
    };
  });

const seedParentAndRunningChild = Effect.fn("test.seedParentAndRunningChild")(function* (input: {
  readonly parentId: ThreadId;
  readonly childId: ThreadId;
  readonly runId: RunId;
  readonly archivedParent?: boolean;
}) {
  const sink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  const projectId = ProjectId.make("project:launch-notices");
  const parent = makeThread(input.parentId, now, {
    projectId,
    ...(input.archivedParent === true ? { archivedAt: now } : {}),
  });
  const child = makeThread(input.childId, now, { projectId });
  const sessionId = ProviderSessionId.make(`session:${input.childId}`);
  const providerThreadId = ProviderThreadId.make(`provider-thread:${input.childId}`);
  const attemptId = RunAttemptId.make(`attempt:${input.runId}`);
  const rootNodeId = NodeId.make(`node:${input.runId}`);
  const turnId = ProviderTurnId.make(`turn:${input.runId}`);
  const session = makeProviderSession(sessionId, now, { providerInstanceId: instanceId });
  const providerThread = makeProviderThread(child.id, providerThreadId, now, {
    providerSessionId: session.id,
    providerInstanceId: instanceId,
    status: "active",
    nativeThreadRef: { driver, nativeId: `native:${input.childId}`, strength: "strong" },
    lastRunOrdinal: 1,
  });
  const run = makeRun(child.id, input.runId, now, {
    ordinal: 1,
    status: "running",
    providerInstanceId: instanceId,
    providerThreadId,
    rootNodeId,
    activeAttemptId: attemptId,
    completedAt: null,
  });
  yield* sink.write({
    events: [
      threadCreatedEvent(`thread:${parent.id}`, parent),
      threadCreatedEvent(`thread:${child.id}`, child),
      {
        id: EventId.make(`session:${child.id}`),
        type: "provider-session.attached",
        threadId: child.id,
        driver: session.driver,
        providerInstanceId: session.providerInstanceId,
        occurredAt: now,
        payload: session,
      },
      providerThreadUpdatedEvent(`provider-thread:${child.id}`, providerThread),
      runEvent(`run:${run.id}`, "run.created", run),
      {
        id: EventId.make(`attempt:${run.id}`),
        type: "run-attempt.updated",
        threadId: child.id,
        runId: run.id,
        nodeId: rootNodeId,
        providerInstanceId: instanceId,
        occurredAt: now,
        payload: {
          id: attemptId,
          runId: run.id,
          attemptOrdinal: 1,
          rootNodeId,
          providerInstanceId: instanceId,
          providerThreadId,
          providerTurnId: turnId,
          reason: "initial",
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      },
      messageUpdatedEvent(
        `message:${run.id}`,
        makeMessage(child.id, run.userMessageId, now, { role: "user", runId: run.id }),
      ),
      {
        id: EventId.make(`turn:${run.id}`),
        type: "provider-turn.updated",
        threadId: child.id,
        runId: run.id,
        driver,
        providerInstanceId: instanceId,
        occurredAt: now,
        payload: {
          id: turnId,
          providerThreadId,
          nodeId: rootNodeId,
          runAttemptId: attemptId,
          nativeTurnRef: null,
          ordinal: 1,
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      },
    ],
  });
  return { parent, child, projectId, run, providerThreadId, now };
});

describe("LaunchCompletionNotices", () => {
  it.effect(
    "[#67034] delivers launch completion notice once after a restart continues the launched run",
    () =>
      Effect.gen(function* () {
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const sink = yield* EventSink.EventSinkV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;

        const { parent, child, projectId, run } = yield* seedParentAndRunningChild({
          parentId: ThreadId.make("parent:restart"),
          childId: ThreadId.make("child:restart"),
          runId: RunId.make("run:child:1"),
        });
        const link = `[Child](t3-thread://v2/${hereEnvironmentId}/${child.id})`;

        // Server #1 registers the notifyOnCompletion watch and then restarts while ordinal:1 runs.
        const server1 = yield* bootNotices();
        yield* server1.notices.watch({
          callerId: parent.id,
          threadId: child.id,
          projectId,
          runId: run.id,
          link,
        });
        expect(yield* pendingNoticeCount()).toBe(1);
        yield* server1.shutdown();
        // Shutdown interruption keeps the durable watch row for the next server boot.
        expect(yield* pendingNoticeCount()).toBe(1);

        // Server #2 startup recovery cancels ordinal:1 and enqueues its restart continuation.
        yield* recovery.reconcile("startup");
        const afterRecovery = yield* threads.getThreadRecords(child.id, ["runs"]);
        expect(afterRecovery.runs.map((candidate) => candidate.status)).toEqual(["cancelled"]);
        expect(yield* outbox.hasPendingRestartContinuation(child.id)).toBe(true);

        // Server #2 boots LaunchCompletionNotices parked behind activation, then activates.
        const activation = yield* Deferred.make<void>();
        const server2 = yield* bootNotices();
        const startScope = yield* Scope.make();
        yield* server2.notices
          .start()
          .pipe(
            Effect.provideService(ServerActivation, Deferred.await(activation)),
            Scope.provide(startScope),
          );
        yield* Deferred.succeed(activation, undefined);

        // Run the restart-continuation outbox effect to create ordinal:2, mark it running,
        // and confirm no premature notice fires while ordinal:2 is still in flight.
        expect(yield* worker.runOnce({ lane: "turns" })).toBe(true);
        const continued = (yield* threads.getThreadRecords(child.id, ["runs"])).runs.find(
          (candidate) => candidate.restartContinuationOfRunId === run.id,
        );
        expect(continued).toBeDefined();
        const startedAt = yield* DateTime.now;
        yield* sink.write({
          events: [
            runEvent("run:child:2:running", "run.updated", {
              ...continued!,
              status: "running",
              startedAt,
            }),
          ],
        });
        expect(
          (yield* threads.getThreadRecords(parent.id, ["messages"])).messages.filter((message) =>
            message.id.startsWith("message:launch-notice:"),
          ),
        ).toHaveLength(0);

        const completedAt = DateTime.add(startedAt, { seconds: 1 });
        yield* sink.write({
          events: [
            runEvent("run:child:2:completed", "run.updated", {
              ...continued!,
              status: "completed",
              startedAt,
              completedAt,
            }),
          ],
        });

        yield* server2.notices.awaitIdle;
        yield* Scope.close(startScope, Exit.void);
        yield* server2.shutdown();

        const parentRecords = yield* threads.getThreadRecords(parent.id, ["messages"]);
        const notices = parentRecords.messages.filter((message) =>
          message.id.startsWith("message:launch-notice:"),
        );
        expect(notices).toHaveLength(1);
        expect(notices[0]).toMatchObject({
          id: MessageId.make(`message:launch-notice:here:${child.id}:${run.id}`),
          text: `The thread you launched, ${link}, ended: completed. Read it with t3_thread_read threadId ${child.id}.`,
          notification: {
            source: { kind: "system", launchedThreadId: child.id },
            threads: [{ threadId: child.id }],
            outcome: "completed",
            summary: "Launched thread completed",
          },
          createdBy: "agent",
          creationSource: "server",
        });
        expect(yield* pendingNoticeCount()).toBe(0);
      }).pipe(Effect.provide(makeTestLayer({ continueThreadsAfterServerUpdate: true }))),
  );

  it.effect(
    "follows multiple restarts, awaits the caller's own restart continuation, and delivers settled runs",
    () =>
      Effect.gen(function* () {
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const sink = yield* EventSink.EventSinkV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;

        const { parent, child, projectId, run, providerThreadId, now } =
          yield* seedParentAndRunningChild({
            parentId: ThreadId.make("parent:multi-restart"),
            childId: ThreadId.make("child:multi-restart"),
            runId: RunId.make("run:multi:1"),
          });

        // Also put the parent in an active turn at shutdown so startup recovery queues a
        // restart continuation for the caller itself before the settled child notice fires.
        const parentSessionId = ProviderSessionId.make(`session:${parent.id}`);
        const parentProviderThreadId = ProviderThreadId.make(`provider-thread:${parent.id}`);
        const parentRunId = RunId.make("run:parent-multi:1");
        const parentAttemptId = RunAttemptId.make(`attempt:${parentRunId}`);
        const parentRootNodeId = NodeId.make(`node:${parentRunId}`);
        const parentTurnId = ProviderTurnId.make(`turn:${parentRunId}`);
        const parentRun = makeRun(parent.id, parentRunId, now, {
          ordinal: 1,
          status: "running",
          providerInstanceId: instanceId,
          providerThreadId: parentProviderThreadId,
          rootNodeId: parentRootNodeId,
          activeAttemptId: parentAttemptId,
          completedAt: null,
        });
        yield* sink.write({
          events: [
            {
              id: EventId.make(`session:${parent.id}`),
              type: "provider-session.attached",
              threadId: parent.id,
              driver,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: makeProviderSession(parentSessionId, now, {
                providerInstanceId: instanceId,
              }),
            },
            providerThreadUpdatedEvent(
              `provider-thread:${parent.id}`,
              makeProviderThread(parent.id, parentProviderThreadId, now, {
                providerSessionId: parentSessionId,
                providerInstanceId: instanceId,
                status: "active",
                nativeThreadRef: { driver, nativeId: `native:${parent.id}`, strength: "strong" },
                lastRunOrdinal: 1,
              }),
            ),
            runEvent(`run:${parentRunId}`, "run.created", parentRun),
            {
              id: EventId.make(`attempt:${parentRunId}`),
              type: "run-attempt.updated",
              threadId: parent.id,
              runId: parentRunId,
              nodeId: parentRootNodeId,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: {
                id: parentAttemptId,
                runId: parentRunId,
                attemptOrdinal: 1,
                rootNodeId: parentRootNodeId,
                providerInstanceId: instanceId,
                providerThreadId: parentProviderThreadId,
                providerTurnId: parentTurnId,
                reason: "initial",
                status: "running",
                startedAt: now,
                completedAt: null,
              },
            },
            messageUpdatedEvent(
              `message:${parentRunId}`,
              makeMessage(parent.id, parentRun.userMessageId, now, {
                role: "user",
                runId: parentRunId,
              }),
            ),
            {
              id: EventId.make(`turn:${parentRunId}`),
              type: "provider-turn.updated",
              threadId: parent.id,
              runId: parentRunId,
              driver,
              providerInstanceId: instanceId,
              occurredAt: now,
              payload: {
                id: parentTurnId,
                providerThreadId: parentProviderThreadId,
                nodeId: parentRootNodeId,
                runAttemptId: parentAttemptId,
                nativeTurnRef: null,
                ordinal: 1,
                status: "running",
                startedAt: now,
                completedAt: null,
              },
            },
          ],
        });

        const server1 = yield* bootNotices();
        yield* server1.notices.watch({
          callerId: parent.id,
          threadId: child.id,
          projectId,
          runId: run.id,
          link: undefined,
        });
        yield* server1.shutdown();

        // First restart cancels ordinal:1 on both parent and child; child finishes ordinal:3
        // before LaunchCompletionNotices attaches while parent's restart continuation is still pending.
        yield* recovery.reconcile("startup");
        expect(yield* outbox.hasPendingRestartContinuation(parent.id)).toBe(true);
        const run2 = makeRun(child.id, RunId.make("run:multi:2"), now, {
          ordinal: 2,
          status: "cancelled",
          completedAt: now,
          providerInstanceId: instanceId,
          providerThreadId,
          restartContinuationOfRunId: run.id,
        });
        const run3 = makeRun(child.id, RunId.make("run:multi:3"), now, {
          ordinal: 3,
          status: "completed",
          providerInstanceId: instanceId,
          providerThreadId,
          restartContinuationOfRunId: run2.id,
        });
        yield* sink.commitCommand({
          commandId: CommandId.make("command:multi-restart-settled"),
          threadId: child.id,
          commandType: "message.dispatch",
          acceptedAt: now,
          events: [
            runEvent("run:multi:2", "run.created", run2),
            runEvent("run:multi:3", "run.created", run3),
          ],
          effects: [],
          cancelUnsettledEffects: {
            effectTypes: ["provider-runtime.continue"],
            reason: "Continuation already ran.",
          },
        });

        const sql = yield* SqlClient.SqlClient;
        const awaitingContinuation = yield* Deferred.make<void>();
        const server2 = yield* bootNotices({
          outbox: {
            ...outbox,
            awaitRestartContinuations: (threadId) =>
              (threadId === parent.id
                ? Deferred.succeed(awaitingContinuation, undefined)
                : Effect.void
              ).pipe(Effect.andThen(outbox.awaitRestartContinuations(threadId))),
          },
        });
        yield* server2.notices.recover;
        // Wait until the recovered watcher is parked on awaitRestartContinuations before checking order.
        yield* Deferred.await(awaitingContinuation);
        expect(
          (yield* threads.getThreadRecords(parent.id, ["messages"])).messages.filter((message) =>
            message.id.startsWith("message:launch-notice:"),
          ),
        ).toHaveLength(0);

        // Process the parent's restart continuation first; then the notice unblocks and queues behind it.
        expect(yield* worker.runOnce({ lane: "turns" })).toBe(true);
        yield* server2.notices.awaitIdle;
        yield* server2.shutdown();

        const parentRecords = yield* threads.getThreadRecords(parent.id, ["messages", "runs"]);
        const continuationRun = parentRecords.runs.find(
          (candidate) => candidate.restartContinuationOfRunId === parentRunId,
        );
        expect(continuationRun).toBeDefined();
        const notices = parentRecords.messages.filter((message) =>
          message.id.startsWith("message:launch-notice:"),
        );
        expect(notices).toHaveLength(1);
        expect(notices[0]?.notification?.summary).toBe("Launched thread completed");
        const parentEvents = yield* sql<{
          readonly sequence: number;
          readonly eventType: string;
          readonly commandId: string | null;
          readonly payloadJson: string;
        }>`
          SELECT
            sequence,
            event_type AS "eventType",
            command_id AS "commandId",
            payload_json AS "payloadJson"
          FROM orchestration_events
          WHERE stream_id = ${parent.id}
          ORDER BY sequence ASC
        `;
        const continuationEvent = parentEvents.find(
          (event) =>
            event.eventType === "run.created" && event.payloadJson.includes(continuationRun!.id),
        );
        const noticeEvent = parentEvents.find(
          (event) => event.commandId === `server:launch-notice:here:${child.id}:${run.id}`,
        );
        expect(continuationEvent).toBeDefined();
        expect(noticeEvent).toBeDefined();
        expect(continuationEvent!.sequence).toBeLessThan(noticeEvent!.sequence);
        expect(yield* pendingNoticeCount()).toBe(0);
      }).pipe(Effect.provide(makeTestLayer({ continueThreadsAfterServerUpdate: true }))),
  );

  it.effect(
    "does not send a duplicate notice when already delivered before a restart or retry",
    () =>
      Effect.gen(function* () {
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const sink = yield* EventSink.EventSinkV2;
        const sql = yield* SqlClient.SqlClient;
        const now = yield* DateTime.now;
        const projectId = ProjectId.make("project:idempotent");
        const parent = makeThread(ThreadId.make("parent:idempotent"), now, { projectId });
        const child = makeThread(ThreadId.make("child:idempotent"), now, { projectId });
        const run = makeRun(child.id, RunId.make("run:idempotent:1"), now, {
          ordinal: 1,
          status: "completed",
          providerInstanceId: instanceId,
        });
        yield* sink.write({
          events: [
            threadCreatedEvent("thread:parent:idempotent", parent),
            threadCreatedEvent("thread:child:idempotent", child),
            runEvent("run:idempotent:1", "run.created", run),
          ],
        });

        const server1 = yield* bootNotices();
        yield* server1.notices.watch({
          callerId: parent.id,
          threadId: child.id,
          projectId,
          runId: run.id,
          link: undefined,
        });
        yield* server1.notices.awaitIdle;
        yield* server1.shutdown();
        expect(yield* pendingNoticeCount()).toBe(0);

        // Simulate a crash after dispatch committed but before the pending row was deleted,
        // plus a launch retry with the same clientRequestId after restart.
        const key = `here:${child.id}:${run.id}`;
        const expiresAt = DateTime.formatIso(DateTime.add(now, { hours: 24 }));
        const createdAt = DateTime.formatIso(now);
        yield* sql`
        INSERT INTO pending_launch_notices (
          notice_key, caller_thread_id, launched_thread_id, launched_project_id,
          launched_run_id, environment_id, link, expires_at, created_at
        )
        VALUES (
          ${key}, ${parent.id}, ${child.id}, ${projectId},
          ${run.id}, NULL, NULL, ${expiresAt}, ${createdAt}
        )
      `;

        const server2 = yield* bootNotices();
        yield* server2.notices.recover;
        yield* server2.notices.watch({
          callerId: parent.id,
          threadId: child.id,
          projectId,
          runId: run.id,
          link: undefined,
        });
        yield* server2.notices.awaitIdle;
        yield* server2.shutdown();

        const parentRecords = yield* threads.getThreadRecords(parent.id, ["messages"]);
        const notices = parentRecords.messages.filter((message) =>
          message.id.startsWith("message:launch-notice:"),
        );
        expect(notices).toHaveLength(1);
        expect(yield* pendingNoticeCount()).toBe(0);
      }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("delivers cancelled when restart has no continuation and skips archived callers", () =>
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;

      const active = yield* seedParentAndRunningChild({
        parentId: ThreadId.make("parent:no-cont"),
        childId: ThreadId.make("child:no-cont"),
        runId: RunId.make("run:no-cont:1"),
      });
      const archived = yield* seedParentAndRunningChild({
        parentId: ThreadId.make("parent:archived"),
        childId: ThreadId.make("child:archived"),
        runId: RunId.make("run:archived:1"),
        archivedParent: true,
      });

      const server1 = yield* bootNotices();
      yield* server1.notices.watch({
        callerId: active.parent.id,
        threadId: active.child.id,
        projectId: active.projectId,
        runId: active.run.id,
        link: undefined,
      });
      yield* server1.notices.watch({
        callerId: archived.parent.id,
        threadId: archived.child.id,
        projectId: archived.projectId,
        runId: archived.run.id,
        link: undefined,
      });
      yield* server1.shutdown();

      yield* recovery.reconcile("startup");

      const server2 = yield* bootNotices();
      yield* server2.notices.recover;
      yield* server2.notices.awaitIdle;
      yield* server2.shutdown();

      const activeNotices = (yield* threads.getThreadRecords(active.parent.id, [
        "messages",
      ])).messages.filter((message) => message.id.startsWith("message:launch-notice:"));
      expect(activeNotices).toHaveLength(1);
      expect(activeNotices[0]?.notification).toMatchObject({
        outcome: "cancelled",
        summary: "Launched thread cancelled",
      });

      const archivedNotices = (yield* threads.getThreadRecords(archived.parent.id, [
        "messages",
      ])).messages.filter((message) => message.id.startsWith("message:launch-notice:"));
      expect(archivedNotices).toHaveLength(0);
      expect(yield* pendingNoticeCount()).toBe(0);
    }).pipe(Effect.provide(makeTestLayer({ continueThreadsAfterServerUpdate: false }))),
  );

  it.effect("resumes cross-environment launch watches across restarts via PeerForwarding", () =>
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const sink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      const projectId = ProjectId.make("project:remote-launch");
      const parent = makeThread(ThreadId.make("parent:remote"), now, { projectId });
      yield* sink.write({
        events: [threadCreatedEvent("thread:parent:remote", parent)],
      });

      const remoteEnvironmentId = EnvironmentId.make("env:remote-box");
      const remoteThreadId = ThreadId.make("thread:remote-child");
      const remoteProjectId = ProjectId.make("project:remote-box");
      const remoteRunId = RunId.make("run:remote:1");
      const remoteLink = `[Remote](t3-thread://v2/${remoteEnvironmentId}/${remoteThreadId})`;

      const waitStarted = yield* Deferred.make<void>();
      const makeForwarding = (
        waitImpl: PeerForwarding.PeerForwarding["Service"]["waitForThread"],
      ): PeerForwarding.PeerForwarding["Service"] => ({
        call: () => Effect.die("unused"),
        readThread: () => Effect.die("unused"),
        interruptThread: () => Effect.die("unused"),
        waitForThread: waitImpl,
        links: () => Effect.die("unused"),
      });

      // Server #1 blocks in PeerForwarding.waitForThread and shuts down mid-wait.
      const server1 = yield* bootNotices({
        forwarding: makeForwarding(() =>
          Deferred.succeed(waitStarted, undefined).pipe(Effect.andThen(Effect.never)),
        ),
      });
      yield* server1.notices.watch({
        callerId: parent.id,
        threadId: remoteThreadId,
        projectId: remoteProjectId,
        runId: remoteRunId,
        link: remoteLink,
        environmentId: remoteEnvironmentId,
      });
      yield* Deferred.await(waitStarted);
      yield* server1.shutdown();
      expect(yield* pendingNoticeCount()).toBe(1);

      // Server #2 hits a transient transport error (e.g. peer restarting or tunnel warming up)
      // on the first poll, retries without dropping the persisted row, and delivers the notice.
      let observedTarget:
        | { readonly environmentId: EnvironmentId; readonly threadId: ThreadId }
        | undefined;
      let transientAttempts = 0;
      const server2 = yield* bootNotices({
        remoteRetrySchedule: Schedule.recurs(3),
        forwarding: makeForwarding((scope, environmentId, input) => {
          transientAttempts += 1;
          expect(scope.environmentId).toBe(hereEnvironmentId);
          expect(scope.thread?.threadId).toBe(parent.id);
          if (transientAttempts === 1) {
            return Effect.fail(
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: "peer restarting",
              }),
            );
          }
          observedTarget = { environmentId, threadId: input.threadId };
          return Effect.succeed({
            threadId: input.threadId,
            runId: input.runId ?? remoteRunId,
            status: "completed",
            timedOut: false,
          });
        }),
      });
      yield* server2.notices.recover;
      yield* server2.notices.awaitIdle;
      yield* server2.shutdown();

      expect(transientAttempts).toBe(2);
      expect(observedTarget).toEqual({
        environmentId: remoteEnvironmentId,
        threadId: remoteThreadId,
      });
      const notices = (yield* threads.getThreadRecords(parent.id, ["messages"])).messages.filter(
        (message) => message.id.startsWith("message:launch-notice:"),
      );
      expect(notices).toHaveLength(1);
      expect(notices[0]).toMatchObject({
        id: MessageId.make(
          `message:launch-notice:${remoteEnvironmentId}:${remoteThreadId}:${remoteRunId}`,
        ),
        text: `The thread you launched, ${remoteLink}, ended: completed. Read it with t3_thread_read threadId ${remoteThreadId} environmentId ${remoteEnvironmentId}.`,
        notification: {
          source: { kind: "system", launchedThreadId: remoteThreadId },
          threads: [{ threadId: remoteThreadId, environmentId: remoteEnvironmentId }],
          outcome: "completed",
          summary: "Launched thread completed",
        },
      });
      expect(yield* pendingNoticeCount()).toBe(0);

      // Final remote refusals (e.g. thread_not_found) stop immediately and clean up the row.
      let finalAttempts = 0;
      const server3 = yield* bootNotices({
        remoteRetrySchedule: Schedule.recurs(3),
        forwarding: makeForwarding(() => {
          finalAttempts += 1;
          return Effect.fail(
            new OrchestratorMcpFailure({
              code: "thread_not_found",
              message: "remote thread deleted",
            }),
          );
        }),
      });
      yield* server3.notices.watch({
        callerId: parent.id,
        threadId: ThreadId.make("thread:remote-missing"),
        projectId: remoteProjectId,
        runId: RunId.make("run:remote:missing"),
        link: undefined,
        environmentId: remoteEnvironmentId,
      });
      yield* server3.notices.awaitIdle;
      yield* server3.shutdown();
      expect(finalAttempts).toBe(1);
      expect(yield* pendingNoticeCount()).toBe(0);
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect(
    "retries transient local wait failures and preserves persisted watches when operational failures exhaust retries",
    () =>
      Effect.gen(function* () {
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const sink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const projectId = ProjectId.make("project:op-failure");
        const parent = makeThread(ThreadId.make("parent:op-failure"), now, { projectId });
        const child = makeThread(ThreadId.make("child:op-failure"), now, { projectId });
        const run = makeRun(child.id, RunId.make("run:op-failure:1"), now, {
          ordinal: 1,
          status: "completed",
          providerInstanceId: instanceId,
        });
        yield* sink.write({
          events: [
            threadCreatedEvent("thread:parent:op-failure", parent),
            threadCreatedEvent("thread:child:op-failure", child),
            runEvent("run:op-failure:1", "run.created", run),
          ],
        });

        // First boot persists the watch while local waitForThread fails continuously;
        // once retries exhaust, the row must remain persisted for recovery.
        let failingAttempts = 0;
        const server1 = yield* bootNotices({
          remoteRetrySchedule: Schedule.recurs(1),
          threads: {
            ...threads,
            waitForThread: () => {
              failingAttempts += 1;
              return Effect.fail(
                new ThreadManagementService.ThreadManagementProjectionLoadError({
                  projectId,
                  threadId: child.id,
                  cause: new Error("transient projection load error"),
                }),
              );
            },
          },
        });
        yield* server1.notices.watch({
          callerId: parent.id,
          threadId: child.id,
          projectId,
          runId: run.id,
          link: undefined,
        });
        yield* server1.notices.awaitIdle;
        yield* server1.shutdown();
        expect(failingAttempts).toBe(2);
        expect(yield* pendingNoticeCount()).toBe(1);
        expect(
          (yield* threads.getThreadRecords(parent.id, ["messages"])).messages.filter((message) =>
            message.id.startsWith("message:launch-notice:"),
          ),
        ).toHaveLength(0);

        // Next boot hits one transient failure, retries within expiry, delivers, and deletes the row.
        let recoveryAttempts = 0;
        const server2 = yield* bootNotices({
          remoteRetrySchedule: Schedule.recurs(2),
          threads: {
            ...threads,
            waitForThread: (input) => {
              recoveryAttempts += 1;
              if (recoveryAttempts === 1) {
                return Effect.fail(
                  new ThreadManagementService.ThreadManagementProjectionLoadError({
                    projectId,
                    threadId: child.id,
                    cause: new Error("transient projection load error"),
                  }),
                );
              }
              return threads.waitForThread(input);
            },
          },
        });
        yield* server2.notices.recover;
        yield* server2.notices.awaitIdle;
        yield* server2.shutdown();
        expect(recoveryAttempts).toBe(2);
        const notices = (yield* threads.getThreadRecords(parent.id, ["messages"])).messages.filter(
          (message) => message.id.startsWith("message:launch-notice:"),
        );
        expect(notices).toHaveLength(1);
        expect(notices[0]?.notification?.summary).toBe("Launched thread completed");
        expect(yield* pendingNoticeCount()).toBe(0);

        // Once a failing watch reaches its expiry budget, an uninterrupted failure reclaims the row.
        const expiredChild = makeThread(ThreadId.make("child:op-expired"), now, { projectId });
        const expiredRun = makeRun(expiredChild.id, RunId.make("run:op-expired:1"), now, {
          ordinal: 1,
          status: "completed",
          providerInstanceId: instanceId,
        });
        yield* sink.write({
          events: [
            threadCreatedEvent("thread:child:op-expired", expiredChild),
            runEvent("run:op-expired:1", "run.created", expiredRun),
          ],
        });
        const server3 = yield* bootNotices({
          remoteRetrySchedule: Schedule.recurs(1),
          threads: {
            ...threads,
            waitForThread: () =>
              Effect.fail(
                new ThreadManagementService.ThreadManagementProjectionLoadError({
                  projectId,
                  threadId: expiredChild.id,
                  cause: new Error("persistent projection load error"),
                }),
              ),
          },
        });
        yield* server3.notices.watch({
          callerId: parent.id,
          threadId: expiredChild.id,
          projectId,
          runId: expiredRun.id,
          link: undefined,
        });
        yield* server3.notices.awaitIdle;
        yield* server3.shutdown();
        expect(yield* pendingNoticeCount()).toBe(1);

        yield* TestClock.adjust("25 hours");
        let expiredAttempts = 0;
        const server4 = yield* bootNotices({
          remoteRetrySchedule: Schedule.recurs(2),
          threads: {
            ...threads,
            waitForThread: () => {
              expiredAttempts += 1;
              return Effect.fail(
                new ThreadManagementService.ThreadManagementProjectionLoadError({
                  projectId,
                  threadId: expiredChild.id,
                  cause: new Error("persistent projection load error"),
                }),
              );
            },
          },
        });
        yield* server4.notices.recover;
        yield* server4.notices.awaitIdle;
        yield* server4.shutdown();
        expect(expiredAttempts).toBe(1);
        expect(yield* pendingNoticeCount()).toBe(0);
      }).pipe(Effect.provide(makeTestLayer())),
  );
});
