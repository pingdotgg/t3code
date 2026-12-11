import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2Run,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { McpSchema, McpServer } from "effect/ai";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as HandoffTestkit from "../peer/handoff/ThreadHandoff.testkit.ts";
import * as PeerLinkRequests from "../peer/PeerLinkRequests.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as Watches from "./ThreadCompletionWatches.ts";

// An agent's thread here starts work on other threads here with notifyOnCompletion, through the
// real orchestrator toolkit, and hears back once that work settles.

const here = EnvironmentId.make("environment-here");
const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const modelSelection = { instanceId, model: "gpt-5.4" };
const projectId = ProjectId.make("project:app");
const callerId = ThreadId.make("thread:caller");
const callerRunId = RunId.make("run:caller");
const callerNode = NodeId.make("node:caller:root");

const callerScope: McpInvocationContext.McpInvocationScope = {
  environmentId: here,
  requestNamespace: "provider-session:caller",
  thread: {
    threadId: callerId,
    providerSessionId: "provider-session:caller",
    providerInstanceId: instanceId,
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const adapter = {
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "thread-completion-watches", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "thread-completion-watches", version: "1" },
  },
  getClient: Effect.die("unused"),
});

/** One environment on `database`, built in its own scope so a test can restart it. */
const makeHere = (database: Context.Context<SqlClient.SqlClient>) =>
  Effect.gen(function* () {
    const layerDatabase = Layer.succeedContext(database);
    const layerOrchestrator = Layer.mergeAll(
      layerDatabase,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer), Layer.provide(layerDatabase)),
      ProviderReplayHarness.layerWithRegistry(
        { name: "thread-completion-watches" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      ),
    ).pipe(
      Layer.provide(
        Layer.succeed(ProviderContinuationRequests.ProviderContinuationRequests, {
          offer: () => Effect.void,
          take: Effect.never,
        }),
      ),
    );
    const layerThreads = ThreadManagement.layer.pipe(
      Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
      Layer.provideMerge(Layer.merge(layerOrchestrator, ServerSettings.layerTest())),
    );
    const layerHere = McpHttpServer.layerOrchestratorToolkit.pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provideMerge(Watches.layer),
      Layer.provide(
        Layer.succeed(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(here),
          getDescriptor: Effect.die("unused"),
        }),
      ),
      Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
      Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
      Layer.provide(Layer.mock(RemoteDelegation.RemoteDelegation)({})),
      Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
      Layer.provide(HandoffTestkit.layerUnused),
      Layer.provide(NodeCrypto.layer),
      Layer.provideMerge(layerThreads),
      Layer.provide(
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
      ),
      Layer.provide(Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({})),
      Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
      Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
      Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
      Layer.provide(Layer.mock(ThreadLaunch.ThreadLaunchService)({})),
      Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
      Layer.fresh,
    );
    const built = yield* Layer.build(layerHere);
    const server = Context.get(built, McpServer.McpServer);
    const watches = Context.get(built, Watches.ThreadCompletionWatches);
    yield* watches.start();
    return {
      orchestrator: Context.get(built, Orchestrator.OrchestratorV2),
      threads: Context.get(built, ThreadManagement.ThreadManagementService),
      sink: Context.get(built, EventSink.EventSinkV2),
      call: (name: string, args: Record<string, unknown>) =>
        server.callTool({ name, arguments: args }).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, callerScope),
          Effect.provideService(McpSchema.McpServerClient, mcpClient),
          Effect.map((result) => {
            expect(result.isError, JSON.stringify(result.content)).toBe(false);
            return result.structuredContent as Record<string, unknown>;
          }),
        ),
      callFails: (name: string, args: Record<string, unknown>) =>
        server.callTool({ name, arguments: args }).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, callerScope),
          Effect.provideService(McpSchema.McpServerClient, mcpClient),
          Effect.map((result) => {
            expect(result.isError).toBe(true);
            return JSON.stringify(result.content);
          }),
        ),
    };
  });
type Here = Effect.Success<ReturnType<typeof makeHere>>;

const createThread = (env: Here, threadId: ThreadId, title: string) =>
  env.orchestrator.dispatch({
    type: "thread.create",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make(`command:create:${threadId}`),
    threadId,
    projectId,
    title,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
  });

const callerProviderThread = ProviderThreadId.make("provider-thread:caller");

/** The caller, mid-turn as its agent calls the tools. */
const seedCaller = (env: Here) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    yield* createThread(env, callerId, "Caller");
    yield* env.sink.write({
      commandId: CommandId.make("command:seed:caller"),
      events: [
        {
          id: EventId.make("event:seed-provider-thread:caller"),
          type: "provider-thread.updated",
          threadId: callerId,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: callerProviderThread,
            driver,
            providerInstanceId: instanceId,
            providerSessionId: null,
            appThreadId: callerId,
            ownerNodeId: callerNode,
            nativeThreadRef: { driver, nativeId: "native:caller", strength: "strong" },
            nativeConversationHeadRef: null,
            status: "active",
            firstRunOrdinal: 1,
            lastRunOrdinal: 1,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          },
        },
      ],
    });
    yield* seedCallerRun(env, callerRunId, 1);
  });

/** Another turn of the caller, running as its agent calls the tools. */
const seedCallerRun = (env: Here, runId: RunId, ordinal: number) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const nodeId = ordinal === 1 ? callerNode : NodeId.make(`node:${runId}:root`);
    yield* env.sink.write({
      commandId: CommandId.make(`command:seed:${runId}`),
      events: [
        {
          id: EventId.make(`event:seed-node:${runId}`),
          type: "node.updated",
          threadId: callerId,
          runId,
          nodeId,
          driver,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: nodeId,
            threadId: callerId,
            runId,
            parentNodeId: null,
            rootNodeId: nodeId,
            kind: "root_turn",
            status: "running",
            countsForRun: true,
            providerThreadId: callerProviderThread,
            providerTurnId: null,
            nativeItemRef: null,
            runtimeRequestId: null,
            checkpointScopeId: null,
            startedAt: now,
            completedAt: null,
          },
        },
        {
          id: EventId.make(`event:seed-run:${runId}`),
          type: "run.updated",
          threadId: callerId,
          runId,
          nodeId,
          providerInstanceId: instanceId,
          occurredAt: now,
          payload: {
            id: runId,
            threadId: callerId,
            ordinal,
            providerInstanceId: instanceId,
            modelSelection,
            providerThreadId: callerProviderThread,
            userMessageId: MessageId.make(`message:seed-user:${runId}`),
            rootNodeId: nodeId,
            activeAttemptId: null,
            status: "running",
            requestedAt: now,
            startedAt: now,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        },
      ],
    });
  });

/** Ends `runId` on `threadId` with `reply`, as its provider would. */
const finishRun = (
  env: Here,
  threadId: ThreadId,
  runId: RunId,
  reply: string,
  status: OrchestrationV2Run["status"] = "completed",
) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const run = (yield* env.orchestrator.getThreadProjection(threadId)).runs.find(
      (candidate) => candidate.id === runId,
    );
    if (run === undefined) return yield* Effect.die(`No run ${runId}`);
    yield* env.sink.write({
      commandId: CommandId.make(`command:finish:${runId}`),
      events: [
        {
          id: EventId.make(`event:reply:${runId}`),
          type: "message.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: {
            id: MessageId.make(`message:reply:${runId}`),
            threadId,
            runId,
            nodeId: null,
            role: "assistant",
            text: reply,
            attachments: [],
            streaming: false,
            createdBy: "agent",
            creationSource: "provider",
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make(`event:finish:${runId}`),
          type: "run.updated",
          threadId,
          runId,
          providerInstanceId: run.providerInstanceId,
          occurredAt: now,
          payload: { ...run, status, startedAt: run.startedAt ?? now, completedAt: now },
        },
      ],
    });
  });

/** The caller's completion notices after `afterSequence`, in order, once there are `count`. */
const noticesWhen = (env: Here, count: number, afterSequence = 0) =>
  env.orchestrator
    .streamStoredEventsFrom({ threadId: callerId, afterSequence, eventType: "message.updated" })
    .pipe(
      Stream.map((stored) => stored.event),
      Stream.filter(
        (event) =>
          event.type === "message.updated" && event.payload.notification?.source.kind === "system",
      ),
      Stream.map((event) => (event.type === "message.updated" ? event.payload : undefined)),
      Stream.take(count),
      Stream.runCollect,
      Effect.map((collected) => Array.from(collected)),
    );

/** Ends the caller's turn, after which it hears about the work that settled meanwhile. */
const endCallerTurn = (env: Here, runId: RunId = callerRunId) =>
  finishRun(env, callerId, runId, "Done for now.");

/** The run a notice started on the caller, which ends like any turn. */
const runOf = (env: Here, messageId: MessageId) =>
  env.orchestrator
    .getThreadProjection(callerId)
    .pipe(Effect.map(({ runs }) => runs.find((run) => run.userMessageId === messageId)));

const sendWatched = (env: Here, threadId: ThreadId, message: string, clientRequestId?: string) =>
  env
    .call("t3_thread_send", {
      threadId,
      message,
      notifyOnCompletion: true,
      ...(clientRequestId === undefined ? {} : { clientRequestId }),
    })
    .pipe(Effect.map((sent) => sent as { runId: RunId; next?: string }));

/** Ends the caller's turn that `notice` started. */
const endNoticeTurn = (env: Here, notice: { readonly id: MessageId } | undefined) =>
  Effect.gen(function* () {
    const wake = notice === undefined ? undefined : yield* runOf(env, notice.id);
    if (wake === undefined) return yield* Effect.die("The notice started no run.");
    yield* finishRun(env, callerId, wake.id, "Noted.");
  });

const watchRows = (database: Context.Context<SqlClient.SqlClient>) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql<{ readonly threadId: string }>`
      SELECT thread_id AS "threadId" FROM thread_completion_watches
      WHERE delivered_at IS NULL ORDER BY thread_id
    `,
  ).pipe(Effect.provide(database));

it.live("watched threads that settle during the caller's turn share one message after it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const env = yield* makeHere(database);
      yield* seedCaller(env);
      const api = ThreadId.make("thread:api");
      const web = ThreadId.make("thread:web");
      yield* createThread(env, api, "API");
      yield* createThread(env, web, "Web");

      const apiRun = yield* sendWatched(env, api, "Fix the API tests.");
      const webRun = yield* sendWatched(env, web, "Fix the web tests.");
      expect(apiRun.next).toMatch(/Do not wait on it or poll it/);
      expect((yield* watchRows(database)).map((row) => row.threadId)).toEqual([api, web]);

      const hook = "https://hooks.test.invalid/api/hooks/sample/";
      yield* finishRun(env, api, apiRun.runId, `API tests pass. Hook: ${hook}Fake_Token_only-01`);
      yield* finishRun(env, web, webRun.runId, "Web build failed.", "failed");
      yield* endCallerTurn(env);
      const [notice] = yield* noticesWhen(env, 1);
      expect(notice?.text).toContain(`${hook}[withheld]`);
      expect(notice?.text).not.toContain("Fake_Token");
      expect(notice?.notification).toMatchObject({
        source: { kind: "system", completionWatch: true },
        outcome: "updated",
        summary: "2 watched threads settled",
      });
      expect(notice?.text).toContain("API tests pass.");
      expect(notice?.text).toContain("Web build failed.");
      expect(notice?.text).toContain(`t3-thread://v2/${here}/${api}`);
      // The notice's turn is not the asking turn's work: a wait on that turn keeps its answer.
      yield* endNoticeTurn(env, notice);
      const waited = yield* env.threads.waitForThread({
        projectId,
        threadId: callerId,
        runId: callerRunId,
        timeoutMs: 1,
        untilDelegatedWorkSettled: true,
      });
      expect(waited.resultRun?.id).toBe(callerRunId);
    }),
  ),
);

it.live("each watched send reports its own run, and a retried send stays one notice", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const env = yield* makeHere(database);
      yield* seedCaller(env);
      const api = ThreadId.make("thread:api");
      yield* createThread(env, api, "API");
      const first = yield* sendWatched(env, api, "Fix the API tests.", "send-first");
      const second = yield* sendWatched(env, api, "Then fix the docs.", "send-second");
      expect((yield* watchRows(database)).map((row) => row.threadId)).toEqual([api, api]);

      yield* finishRun(env, api, first.runId, "API tests pass.");
      yield* endCallerTurn(env);
      const [notice] = yield* noticesWhen(env, 1);
      expect(notice?.text).toContain("API tests pass.");
      expect(notice?.text).not.toContain("Docs fixed.");

      // In the turn the notice started, the agent retries the first send after a lost reply:
      // same run, already reported, so no second notice is owed for it, nor promised.
      const replayed = yield* sendWatched(env, api, "Fix the API tests.", "send-first");
      expect(replayed.runId).toBe(first.runId);
      expect(replayed.next).toBeUndefined();
      yield* finishRun(env, api, second.runId, "Docs fixed.");
      yield* endNoticeTurn(env, notice);
      const [, next] = yield* noticesWhen(env, 2);
      expect(next?.text).toContain("Docs fixed.");
      expect(next?.text).not.toContain("API tests pass.");
    }),
  ),
);

it.live("a watch survives a restart and still reports what settled while the server was down", () =>
  Effect.gen(function* () {
    const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
    const target = ThreadId.make("thread:migration");
    yield* Effect.scoped(
      Effect.gen(function* () {
        const env = yield* makeHere(database);
        yield* seedCaller(env);
        yield* createThread(env, target, "Migration");
        const { runId } = yield* sendWatched(env, target, "Run the migration.");
        // Settled, but the caller is still busy, so no notice goes before the server stops.
        yield* finishRun(env, target, runId, "Migration applied.");
      }),
    );
    yield* Effect.scoped(
      Effect.gen(function* () {
        const env = yield* makeHere(database);
        // Taken once recovery runs, so only a notice sent after the restart counts.
        const beforeRestart = yield* env.threads.getThreadEventSequence(callerId);
        yield* endCallerTurn(env);
        const [notice] = yield* noticesWhen(env, 1, beforeRestart);
        expect(notice?.notification).toMatchObject({ outcome: "completed" });
        expect(notice?.text).toContain("Migration applied.");
      }),
    );
  }).pipe(Effect.scoped),
);

it.live("cancelling a watch or stopping the caller ends it without touching the thread", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const env = yield* makeHere(database);
      yield* seedCaller(env);
      const cancelled = ThreadId.make("thread:cancelled");
      const stopped = ThreadId.make("thread:stopped");
      const later = ThreadId.make("thread:later");
      yield* createThread(env, cancelled, "Cancelled");
      yield* createThread(env, stopped, "Stopped");
      yield* createThread(env, later, "Later");
      const cancelledRun = yield* sendWatched(env, cancelled, "Long job.");
      const stoppedRun = yield* sendWatched(env, stopped, "Other long job.");

      // Cancelling reads nothing of the thread: only this thread's watch on it ends.
      const waited = yield* env.call("t3_thread_wait", {
        threadId: cancelled,
        notifyOnCompletion: "cancel",
      });
      expect(waited).toMatchObject({ threadId: cancelled, runId: null, timedOut: false });
      expect(waited.next).toMatch(/Stopped watching it/);
      expect((yield* watchRows(database)).map((row) => row.threadId)).toEqual([stopped]);

      // The user stops the caller: its watches end, as its pull request watches do.
      yield* env.orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("command:stop:caller"),
        threadId: callerId,
      });
      yield* finishRun(env, callerId, callerRunId, "Stopped.", "interrupted");
      // A notice already composed when the Stop landed is dropped where it is sent.
      yield* env.orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:late-notice"),
        threadId: callerId,
        messageId: MessageId.make("message:late-notice"),
        text: "Late notice.",
        notification: { source: { kind: "system" }, outcome: "completed", summary: "Late" },
        attachments: [],
        unlessStoppedSince: { runId: callerRunId, sequence: 0 },
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
      // A watch its agent asks for after the Stop still counts.
      const callerRun2 = RunId.make("run:caller-2");
      yield* seedCallerRun(env, callerRun2, 2);
      const laterRun = yield* sendWatched(env, later, "One more job.");

      yield* finishRun(env, cancelled, cancelledRun.runId, "Done anyway.");
      yield* finishRun(env, stopped, stoppedRun.runId, "Also done.");
      yield* finishRun(env, later, laterRun.runId, "Later is done.");
      yield* endCallerTurn(env, callerRun2);
      const [notice] = yield* noticesWhen(env, 1);
      expect(notice?.text).toContain("Later is done.");
      expect(notice?.text).not.toContain("Late notice.");
      expect(notice?.text).not.toContain("Done anyway.");
      expect(notice?.text).not.toContain("Also done.");
      // The stopped watch ended before this notice went: no later notice for it.
      expect((yield* watchRows(database)).map((row) => row.threadId)).not.toContain(stopped);
      // Neither watched thread was stopped: their runs finished as their providers said.
      const runs = (yield* env.orchestrator.getThreadProjection(stopped)).runs;
      expect(runs.find((run) => run.id === stoppedRun.runId)?.status).toBe("completed");
    }),
  ),
);

it.live("a late wait returns settled work at once and watches unsettled work", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const env = yield* makeHere(database);
      yield* seedCaller(env);
      const done = ThreadId.make("thread:done");
      const busy = ThreadId.make("thread:busy");
      yield* createThread(env, done, "Done");
      yield* createThread(env, busy, "Busy");
      const doneRun = (yield* env.call("t3_thread_send", { threadId: done, message: "Go." }))
        .runId as RunId;
      const busyRun = (yield* env.call("t3_thread_send", { threadId: busy, message: "Go." }))
        .runId as RunId;
      yield* finishRun(env, done, doneRun, "Finished.");

      const settled = yield* env.call("t3_thread_wait", {
        threadId: done,
        notifyOnCompletion: true,
      });
      expect(settled).toMatchObject({
        runId: doneRun,
        status: "completed",
        timedOut: false,
        resultRun: { runId: doneRun, status: "completed" },
      });
      expect(settled.next).toBeUndefined();

      expect(
        yield* env.callFails("t3_thread_wait", {
          threadId: busy,
          notifyOnCompletion: true,
          untilOutput: true,
        }),
      ).toContain("cannot wait for output");
      // Its short wait on unsettled work runs on the real clock: a millisecond.
      const watching = yield* env.call("t3_thread_wait", {
        threadId: busy,
        notifyOnCompletion: true,
      });
      expect(watching.next).toMatch(/Do not wait on it or poll it/);
      expect((yield* watchRows(database)).map((row) => row.threadId)).toEqual([busy]);
      yield* finishRun(env, busy, busyRun, "Busy is done.");
      yield* endCallerTurn(env);
      const [notice] = yield* noticesWhen(env, 1);
      expect(notice?.text).toContain("Busy is done.");
      expect(notice?.text).not.toContain("Finished.");

      // A watch needs a thread to message, and work that can settle.
      const idle = ThreadId.make("thread:idle");
      yield* createThread(env, idle, "Idle");
      expect(
        yield* env.callFails("t3_thread_wait", { threadId: idle, notifyOnCompletion: true }),
      ).toContain("no run");
      expect(
        yield* env.callFails("t3_thread_send", {
          threadId: callerId,
          message: "Me?",
          notifyOnCompletion: true,
        }),
      ).toContain("cannot watch itself");

      // Starting or ending a watch is a write: a caller with no turn running may only wait.
      yield* endNoticeTurn(env, notice);
      expect(
        yield* env.callFails("t3_thread_wait", { threadId: done, notifyOnCompletion: true }),
      ).toContain("no longer owns an active thread run");
      expect(yield* env.call("t3_thread_wait", { threadId: done })).toMatchObject({
        runId: doneRun,
        status: "completed",
      });
    }),
  ),
);

it.live("a watch waits for the thread's pull request checks, not just its run", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const env = yield* makeHere(database);
      yield* seedCaller(env);
      const target = ThreadId.make("thread:pr");
      const docs = ThreadId.make("thread:docs");
      yield* createThread(env, target, "PR");
      yield* createThread(env, docs, "Docs");
      const run = yield* sendWatched(env, target, "Open the PR and watch CI.");
      const docsRun = yield* sendWatched(env, docs, "Update the docs.");
      const key = { host: "github.com", repository: "acme/app", number: 7 };
      yield* env.orchestrator.dispatch({
        type: "thread.pull-request.watch",
        commandId: CommandId.make("command:watch-pr"),
        threadId: target,
        ...key,
        watching: true,
        checksPending: true,
        link: { url: "https://github.com/acme/app/pull/7", source: "agent" },
      });
      yield* finishRun(env, target, run.runId, "PR opened, CI running.");
      yield* finishRun(env, docs, docsRun.runId, "Docs updated.");
      yield* endCallerTurn(env);
      // The PR thread's run ended, but its checks still run, so only the docs thread is news.
      const [first] = yield* noticesWhen(env, 1);
      expect(first?.text).toContain("Docs updated.");
      expect(first?.text).not.toContain("PR opened");

      yield* endNoticeTurn(env, first);

      // The checks pass: the watch stops holding and wakes the thread, whose answer is the news.
      const watch = (yield* env.orchestrator.getThreadProjection(target)).thread.pullRequests?.[0]
        ?.watch;
      if (watch === undefined) return yield* Effect.die("The pull request is not watched.");
      yield* env.orchestrator.dispatch({
        type: "thread.pull-request-watch.sync",
        commandId: CommandId.make("command:checks-passed"),
        threadId: target,
        ...key,
        startedAt: watch.startedAt,
        watch: { ...watch, checksPending: false, passed: true },
        checksPendingBefore: true,
        wake: {
          messageId: MessageId.make("message:checks-passed"),
          text: "Checks passed on #7.",
          notification: { source: { kind: "monitor" }, outcome: "completed", summary: "#7 passed" },
        },
      });
      const checksRun = yield* env.orchestrator
        .getThreadProjection(target)
        .pipe(
          Effect.map(({ runs }) =>
            runs.find((run) => run.userMessageId === MessageId.make("message:checks-passed")),
          ),
        );
      if (checksRun === undefined) return yield* Effect.die("The checks wake started no run.");
      yield* finishRun(env, target, checksRun.id, "CI is green; ready to merge.");
      const [, second] = yield* noticesWhen(env, 2);
      expect(second?.text).toContain("CI is green; ready to merge.");
      expect(second?.text).not.toContain("PR opened, CI running.");
      expect(second?.text).toContain("https://github.com/acme/app/pull/7");
    }),
  ),
);
