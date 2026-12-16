import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  isOrchestrationV2WorkActive,
  type OrchestrationV2Run,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as EventStore from "./EventStore.ts";
import * as TestClock from "effect/testing/TestClock";
import { McpSchema, McpServer } from "effect/ai";

import { notHomeLayer } from "../home/HomeTestkit.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as HandoffImport from "../peer/handoff/HandoffImport.ts";
import * as ThreadHandoff from "../peer/handoff/ThreadHandoff.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as RemoteDelegation from "../peer/RemoteDelegation.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import { pendingStoppedDelegatedTasks } from "./RestartBackgroundNote.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import * as ThreadLaunchService from "./ThreadLaunchService.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("Runs here never reach a provider"),
} as ProviderAdapter.ProviderAdapter["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = ThreadManagementService.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      layerDatabase,
      ProjectionStore.layer.pipe(
        Layer.provide(NodeCrypto.layerDigest),
        Layer.provide(layerDatabase),
      ),
      EventStore.layer.pipe(Layer.provide(layerDatabase)),
      EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
      ProviderReplayHarness.layerWithRegistry(
        { name: "thread-stop" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      ),
    ),
  ),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
);

const pullRequest = (number: number) => ({
  host: "github.com",
  repository: "pingdotgg/t3code",
  number,
});

const createWatchingThread = (threadId: ThreadId, number: number) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: ProjectId.make("project:thread-stop"),
      title: threadId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* watch(threadId, number);
  });

const watch = (threadId: ThreadId, number: number) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.pull-request.watch",
      commandId: CommandId.make(`watch:${threadId}:${number}`),
      threadId,
      ...pullRequest(number),
      watching: true,
      link: { url: `https://github.com/pingdotgg/t3code/pull/${number}`, source: "agent" },
    });
  });

const send = (threadId: ThreadId, text: string, type: "start_immediately" | "queue_after_active") =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`send:${threadId}:${text}`),
      threadId,
      messageId: MessageId.make(`message:${threadId}:${text}`),
      text,
      attachments: [],
      dispatchMode: { type },
      createdBy: "user",
      creationSource: "web",
    });
  });

const delegate = (parentThreadId: ThreadId, task: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs.at(-1)!;
    yield* orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make(`delegate:${task}`),
      parentThreadId,
      parentRunId: parentRun.id,
      parentNodeId: parentRun.rootNodeId!,
      task,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      completionWake: "always",
      createdBy: "agent",
      creationSource: "mcp",
    });
    const projection = yield* orchestrator.getThreadProjection(parentThreadId);
    return projection.subagents.find((candidate) => candidate.prompt === task)!.childThreadId!;
  });

const threadState = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projection = yield* orchestrator.getThreadProjection(threadId);
    return {
      runs: projection.runs.map((run) => `${run.status}${run.queueHeld === true ? ":held" : ""}`),
      watched: (projection.thread.pullRequests ?? [])
        .filter((link) => link.watch !== undefined)
        .map((link) => link.number),
    };
  });

const completeChildRun = (threadId: ThreadId, run: OrchestrationV2Run, answer: string) =>
  Effect.gen(function* () {
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const now = yield* DateTime.now;
    yield* projections.apply({
      id: EventId.make(`event:${run.id}:answer`),
      type: "message.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: {
        id: MessageId.make(`message:${run.id}:answer`),
        threadId,
        runId: run.id,
        nodeId: null,
        role: "assistant",
        text: answer,
        attachments: [],
        streaming: false,
        createdBy: "agent",
        creationSource: "server",
        createdAt: now,
        updatedAt: now,
      },
    });
    yield* projections.apply({
      id: EventId.make(`event:${run.id}:completed`),
      type: "run.updated",
      threadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "completed", startedAt: now, completedAt: now },
    });
  });

it.effect("a repeated Stop that changes nothing still stops the delegated tasks", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const sql = yield* SqlClient.SqlClient;
    const parentThreadId = ThreadId.make("thread:stop-again");
    yield* createWatchingThread(parentThreadId, 1);
    yield* send(parentThreadId, "first", "start_immediately");
    yield* delegate(parentThreadId, "stop-again child");
    const now = yield* DateTime.now;
    const run = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
    yield* projections.apply({
      id: EventId.make("event:stop-again:run-completed"),
      type: "run.updated",
      threadId: parentThreadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "completed", completedAt: now },
    });
    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop-again:first"),
      threadId: parentThreadId,
    });

    // The first Stop already disposed the delivery and ended the watch, so this one only names
    // itself on the task, so a Resume undoes the latest Stop.
    const again = yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop-again:second"),
      threadId: parentThreadId,
    });
    assert.deepEqual(
      again.storedEvents.map(({ event }) =>
        event.type === "subagent.updated" ? event.payload.stoppedBy : event.type,
      ),
      [CommandId.make("stop-again:second")],
    );
    const walks = yield* sql<{ readonly command_id: string }>`
      SELECT command_id FROM orchestration_v2_effect_outbox
      WHERE effect_type = 'delegated-tasks.stop'
    `;
    assert.deepEqual(
      walks.map((row) => row.command_id),
      ["stop-again:first", "stop-again:second"],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { followUp: "started its turn", startedBeforeRelease: true },
  { followUp: "was promoted", startedBeforeRelease: false },
  { followUp: "switched provider instance", startedBeforeRelease: true, switchesInstance: true },
  { followUp: "has fresh context", startedBeforeRelease: true, freshContext: true },
  { followUp: "is sent over MCP after Force stop", startedBeforeRelease: false, viaMcp: true },
])(
  "Force stop keeps only the session of a follow-up that $followUp",
  ({ startedBeforeRelease, switchesInstance = false, freshContext = false, viaMcp = false }) =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("thread-stop-force-stop-follow-up");
      const driver = adapter.driver;
      const otherInstanceId = ProviderInstanceId.make("codex-other");
      const eventQueues = new Map<
        ProviderSessionId,
        Queue.Queue<ProviderAdapter.ProviderAdapterEvent>
      >();
      const started: Array<ProviderAdapter.ProviderAdapterTurnInput> = [];
      const interrupted: Array<ProviderAdapter.ProviderAdapterInterruptInput> = [];
      const interruptStarted = yield* Deferred.make<void>();
      let opened = 0;
      // Fresh context on a one-thread-per-session provider puts the follow-up on its own session.
      // The session itself reports shared threads so fresh-context cleanup leaves the stopped
      // run's session to Force stop, as pending background work would.
      const adapterCapabilities = freshContext
        ? {
            ...CodexProviderCapabilities,
            sessions: {
              ...CodexProviderCapabilities.sessions,
              supportsMultipleProviderThreadsPerSession: false,
            },
          }
        : CodexProviderCapabilities;
      const liveAdapter = (
        instanceId: ProviderInstanceId,
      ): ProviderAdapter.ProviderAdapter["Service"] => ({
        ...adapter,
        instanceId,
        getCapabilities: () => Effect.succeed(adapterCapabilities),
        openSession: (input) =>
          Effect.gen(function* () {
            opened += 1;
            const now = yield* DateTime.now;
            const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterEvent>();
            eventQueues.set(input.providerSessionId, events);
            return {
              instanceId,
              driver,
              providerSessionId: input.providerSessionId,
              providerSession: {
                id: input.providerSessionId,
                driver,
                providerInstanceId: instanceId,
                status: "ready",
                cwd,
                model: modelSelection.model,
                capabilities: CodexProviderCapabilities,
                createdAt: now,
                updatedAt: now,
                lastError: null,
              },
              events: Stream.fromQueue(events),
              ensureThread: ({ threadId }) =>
                Effect.succeed({
                  id: ProviderThreadId.make(
                    `provider-thread:${input.providerSessionId}:${threadId}`,
                  ),
                  driver,
                  providerInstanceId: instanceId,
                  providerSessionId: input.providerSessionId,
                  appThreadId: threadId,
                  ownerNodeId: null,
                  nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
                  nativeConversationHeadRef: null,
                  status: "idle",
                  firstRunOrdinal: null,
                  lastRunOrdinal: null,
                  handoffIds: [],
                  forkedFrom: null,
                  createdAt: now,
                  updatedAt: now,
                }),
              resumeThread: ({ providerThread }) => Effect.succeed(providerThread),
              startTurn: (turn) =>
                Effect.gen(function* () {
                  started.push(turn);
                  yield* Queue.offer(events, {
                    type: "provider_turn.updated",
                    driver,
                    providerTurn: {
                      id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                      providerThreadId: turn.providerThread.id,
                      nodeId: turn.rootNodeId,
                      runAttemptId: turn.attemptId,
                      nativeTurnRef: {
                        driver,
                        nativeId: `native:${turn.attemptId}`,
                        strength: "strong",
                      },
                      ordinal: turn.providerTurnOrdinal,
                      status: "running",
                      startedAt: now,
                      completedAt: null,
                    },
                  });
                }),
              steerTurn: () => Effect.die("unused"),
              interruptTurn: (interrupt) =>
                Effect.sync(() => interrupted.push(interrupt)).pipe(
                  Effect.andThen(
                    viaMcp
                      ? Deferred.succeed(interruptStarted, undefined).pipe(
                          Effect.andThen(Effect.never),
                        )
                      : Effect.void,
                  ),
                ),
              respondToRuntimeRequest: () => Effect.die("unused"),
              readThreadSnapshot: () => Effect.die("unused"),
              rollbackThread: () => Effect.die("unused"),
              forkThread: () => Effect.die("unused"),
            };
          }),
      });
      // The settlement promotes the follow-up; optionally its turn starts before Force stop releases.
      const layerSessionsStartingFollowUpFirst = Layer.effect(
        ProviderSessionManager.ProviderSessionManagerV2,
        Effect.gen(function* () {
          const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          return ProviderSessionManager.ProviderSessionManagerV2.of({
            ...sessions,
            releaseUnlessBusy: (input) =>
              (startedBeforeRelease ? worker.drain().pipe(Effect.orDie) : Effect.void).pipe(
                Effect.andThen(sessions.releaseUnlessBusy(input)),
              ),
          });
        }),
      );
      const layerLive = ThreadManagementService.layer.pipe(
        Layer.provide(layerSessionsStartingFollowUpFirst),
        Layer.provideMerge(
          Layer.mergeAll(
            layerDatabase,
            ProjectionStore.layer.pipe(
              Layer.provide(NodeCrypto.layerDigest),
              Layer.provide(layerDatabase),
            ),
            EventStore.layer.pipe(Layer.provide(layerDatabase)),
            EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
            ProviderReplayHarness.layerWithRegistry(
              { name: "thread-stop-force-stop-follow-up" },
              ProviderAdapterRegistry.layerFromAdapters([
                liveAdapter(instanceId),
                liveAdapter(otherInstanceId),
              ]),
              { databaseLayer: layerDatabase, runEffectWorker: false },
            ),
          ),
        ),
        Layer.provideMerge(ServerSettings.layerTest()),
        Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
      );
      const layerMcp = McpHttpServer.layerOrchestratorToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
        Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
        Layer.provide(Layer.mock(ProviderRegistry.ProviderRegistry)({})),
        Layer.provide(Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({})),
        Layer.provide(Layer.mock(ScheduledTaskService.ScheduledTaskService)({})),
        Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
        Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
        Layer.provide(Layer.mock(RemoteDelegation.RemoteDelegation)({})),
        Layer.provide(
          Layer.merge(
            Layer.mock(ThreadHandoff.ThreadHandoff)({}),
            Layer.mock(HandoffImport.HandoffImport)({}),
          ),
        ),
        Layer.provide(Layer.mock(PeerForwarding.PeerForwarding)({})),
        Layer.provide(Layer.mock(PeerLinkRequests.PeerLinkRequests)({})),
        Layer.provide(Layer.mock(PeerLinks.PeerLinks)({})),
        Layer.provide(notHomeLayer),
        Layer.provide(NodeCrypto.layer),
        Layer.provideMerge(layerLive),
      );

      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
        const threads = yield* ThreadManagementService.ThreadManagementService;
        const threadId = ThreadId.make("thread:force-stop-follow-up");
        const runningTurn = orchestrator.streamDomainEvents.pipe(
          Stream.filter(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          ),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create:force-stop-follow-up"),
          threadId,
          projectId: ProjectId.make("project:thread-stop"),
          title: "Force stop follow-up",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const firstRunning = yield* runningTurn;
        yield* send(threadId, "first", "start_immediately");
        yield* worker.drain();
        yield* Fiber.join(firstRunning);
        const queueFollowUp = orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("send:force-stop-follow-up"),
          threadId,
          messageId: MessageId.make("message:force-stop-follow-up"),
          text: "follow-up",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          ...(switchesInstance
            ? { modelSelection: { ...modelSelection, instanceId: otherInstanceId } }
            : {}),
          ...(freshContext ? { freshContext } : {}),
          createdBy: "user",
          creationSource: "web",
        });

        const result = yield* viaMcp
          ? Effect.gen(function* () {
              const server = yield* McpServer.McpServer;
              const clientInfo = { name: "force-stop-test", version: "1" };
              const call = (name: string, args: Record<string, unknown>) =>
                server.callTool({ name, arguments: { threadId, ...args } }).pipe(
                  Effect.provideService(McpInvocationContext.McpInvocationContext, {
                    environmentId: EnvironmentId.make("environment:mcp-force-stop"),
                    requestNamespace: "client:force-stop-test",
                    thread: undefined,
                    client: { sessionId: "force-stop-test", label: "Test", access: "full-access" },
                    capabilities: new Set<McpInvocationContext.McpCapability>(["orchestration"]),
                    issuedAt: 0,
                  }),
                  Effect.provideService(McpSchema.McpServerClient, {
                    clientId: 1,
                    protocolVersion: "2025-06-18",
                    clientCapabilities: {},
                    clientInfo,
                    initializePayload: {
                      protocolVersion: "2025-06-18",
                      capabilities: {},
                      clientInfo,
                    },
                    getClient: Effect.die("unused"),
                  }),
                );
              const runId = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!.id;
              const stop = yield* call("t3_thread_interrupt", { stop: true });
              assert.deepInclude(stop.structuredContent, { runId, status: "interrupt_requested" });
              const stopWorker = yield* worker.drain().pipe(Effect.forkScoped);
              yield* Deferred.await(interruptStarted);
              yield* TestClock.adjust("15 seconds");
              yield* Fiber.join(stopWorker);
              assert.lengthOf(interrupted, 1);
              assert.equal(
                (yield* orchestrator.getThreadProjection(threadId)).runs[0]?.status,
                "running",
              );

              const result = yield* call("t3_thread_force_stop", { runId });
              assert.deepEqual(result.structuredContent, {
                outcome: "released",
                sharedWithThreadIds: [],
              });
              assert.equal(
                (yield* orchestrator.getThreadProjection(threadId)).runs[0]?.status,
                "interrupted",
              );
              assert.isFalse(yield* sessions.isLive(started[0]!.providerThread.providerSessionId!));

              const followUp = yield* call("t3_thread_send", { message: "follow-up" });
              assert.isNotTrue(followUp.isError);
              yield* worker.drain();
              const retry = yield* call("t3_thread_force_stop", { runId });
              assert.isTrue(retry.isError);
              const error = retry.content[0];
              assert.equal(
                error?.type === "text" && JSON.parse(error.text).code,
                "thread_not_interruptible",
              );
              return result.structuredContent;
            })
          : queueFollowUp.pipe(Effect.andThen(threads.forceStopThread({ threadId })));
        yield* worker.drain();

        assert.deepEqual(
          started.map((turn) => turn.runOrdinal),
          [1, 2],
          "the follow-up did not start its turn",
        );
        assert.equal(
          opened,
          switchesInstance || freshContext || viaMcp ? 2 : 1,
          "unexpected number of provider sessions",
        );
        const [stopped, followUp] = [started[0]!, started[1]!];
        const providerSessionId = followUp.providerThread.providerSessionId!;
        if (!viaMcp) {
          assert.equal(
            yield* sessions.isLive(stopped.providerThread.providerSessionId!),
            !switchesInstance && !freshContext,
            "Force stop kept the stopped run's session for a follow-up on another session",
          );
        }
        assert.isFalse(
          interrupted.some((interrupt) =>
            String(interrupt.providerTurnId).includes(followUp.attemptId),
          ),
          "Force stop of the first run interrupted the follow-up's turn",
        );
        assert.isTrue(
          yield* sessions.isLive(providerSessionId),
          "Force stop of the first run released the session the follow-up's turn is running on",
        );
        assert.deepEqual(
          result,
          { outcome: "released", sharedWithThreadIds: [] },
          "Force stop detached the thread the follow-up runs on as if its session were shared",
        );

        // The first run's provider never confirms the stop; the follow-up's turn ends normally.
        const beforeTerminal = yield* orchestrator.getThreadEventSequence(threadId);
        yield* Queue.offer(eventQueues.get(providerSessionId)!, {
          type: "turn.terminal",
          driver,
          providerThreadId: followUp.providerThread.id,
          providerTurnId: ProviderTurnId.make(`provider-turn:${followUp.attemptId}`),
          runOrdinal: followUp.runOrdinal,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });
        yield* orchestrator.streamDomainEventsFrom(beforeTerminal).pipe(
          Stream.filter(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === followUp.runId &&
              ThreadManagementService.isTerminalRunStatus(event.payload.status),
          ),
          Stream.take(1),
          Stream.runDrain,
        );
        yield* worker.drain();
        yield* TestClock.adjust("31 minutes");
        assert.equal(
          (yield* orchestrator.getThreadProjection(threadId)).runs[1]?.status,
          "completed",
        );
        assert.isFalse(
          yield* sessions.isLive(providerSessionId),
          "the stopped run's unconfirmed turn kept the session from going idle",
        );
      }).pipe(Effect.provide(layerMcp));
    }),
);

it.effect(
  "Resume on a child its parent's Stop ended reopens that task, so the child's result reaches the parent under it",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const parentThreadId = ThreadId.make("thread:stop-resume-parent");
      yield* createWatchingThread(parentThreadId, 3);
      yield* send(parentThreadId, "first", "start_immediately");
      const childThreadId = yield* delegate(parentThreadId, "resumed child task");
      const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
      const stopCommandId = CommandId.make("stop-resume-parent");
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: stopCommandId,
        threadId: parentThreadId,
        runId: parentRun.id,
        holdQueue: true,
      });
      yield* threads.stopDelegatedTasks({ threadId: parentThreadId, commandId: stopCommandId });
      yield* orchestrator.recoverDelegatedTasks;
      const interrupted = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
      assert.equal(interrupted.status, "interrupted");
      const childTask = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
      assert.equal(childTask.status, "interrupted");
      assert.equal(childTask.stoppedBy, stopCommandId);

      // The user presses Resume on the stopped child.
      const resumeMessageId = MessageId.make("message:stop-resume-child:resume");
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("resume:stop-resume-child"),
        threadId: childThreadId,
        messageId: resumeMessageId,
        text: "",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        manualContinuationOfRunId: interrupted.id,
        createdBy: "user",
        creationSource: "web",
      });
      const resumed = (yield* orchestrator.getThreadProjection(childThreadId)).runs.find(
        (run) => run.userMessageId === resumeMessageId,
      )!;
      // The continuation carries the task the Stop ended, so no second task stands in for it.
      const reopened = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents;
      assert.deepEqual(
        reopened.map((task) => [task.id, task.stoppedBy, task.result, task.completionDelivery]),
        [[childTask.id, undefined, null, { state: "pending", observedByRunId: null }]],
      );
      assert.isTrue(isOrchestrationV2WorkActive(reopened[0]!.status));

      yield* completeChildRun(childThreadId, resumed, "CHILD_DONE");
      yield* orchestrator.recoverDelegatedTasks;

      const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
        (candidate) => candidate.id === childTask.id,
      );
      assert.equal(task?.status, "completed");
      assert.include(task?.result ?? "", "CHILD_DONE");
      assert.notEqual(task?.completionDelivery?.state, "disposed");
      // Resume settled what the Stop ended, so the parent is not told to start the task again.
      const parentProjection = yield* orchestrator.getThreadProjection(parentThreadId);
      assert.deepEqual(
        pendingStoppedDelegatedTasks({
          providerThreadId: parentRun.providerThreadId,
          runs: parentProjection.runs,
          providerTurns: parentProjection.providerTurns,
          attempts: parentProjection.attempts,
          subagents: parentProjection.subagents,
          compactionMessageIds: new Set(),
        }).map((candidate) => candidate.id),
        [],
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "Resume on a stopped parent resumes the tasks its Stop ended, deepest first, and only once",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const sql = yield* SqlClient.SqlClient;
      // An idle parent waiting on its child and grandchild, as the scheduled threads Stop hit were.
      const parentThreadId = ThreadId.make("thread:undo-stop-parent");
      yield* createWatchingThread(parentThreadId, 4);
      yield* send(parentThreadId, "plan", "start_immediately");
      const childThreadId = yield* delegate(parentThreadId, "undo-stop child");
      const grandchildThreadId = yield* delegate(childThreadId, "undo-stop grandchild");
      const now = yield* DateTime.now;
      const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
      yield* projections.apply({
        id: EventId.make("event:undo-stop-parent:run-completed"),
        type: "run.updated",
        threadId: parentThreadId,
        runId: parentRun.id,
        occurredAt: now,
        payload: { ...parentRun, status: "completed", startedAt: now, completedAt: now },
      });

      const stopCommandId = CommandId.make("undo-stop:stop");
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: stopCommandId,
        threadId: parentThreadId,
      });
      yield* threads.stopDelegatedTasks({ threadId: parentThreadId, commandId: stopCommandId });
      yield* orchestrator.recoverDelegatedTasks;
      assert.deepEqual((yield* threadState(childThreadId)).runs, ["interrupted"]);
      assert.deepEqual((yield* threadState(grandchildThreadId)).runs, ["interrupted"]);
      const stoppedTasks = Effect.gen(function* () {
        const parent = yield* orchestrator.getThreadProjection(parentThreadId);
        const child = yield* orchestrator.getThreadProjection(childThreadId);
        return [...parent.subagents, ...child.subagents].map((task) => task.stoppedBy);
      });
      assert.deepEqual(yield* stoppedTasks, [
        stopCommandId,
        CommandId.make(`${stopCommandId}:stop:${childThreadId}`),
      ]);

      const resumeCommandId = CommandId.make("undo-stop:resume");
      yield* orchestrator.dispatch({
        type: "thread.resume",
        commandId: resumeCommandId,
        threadId: parentThreadId,
      });
      const effects = yield* sql<{ readonly effect_type: string }>`
        SELECT effect_type FROM orchestration_v2_effect_outbox WHERE command_id = ${resumeCommandId}
      `;
      assert.deepEqual(
        effects.map((row) => row.effect_type),
        ["thread.resume"],
      );
      yield* threads.resumeStoppedThread({ threadId: parentThreadId, commandId: resumeCommandId });

      // Both stopped threads continue their cut-short runs; the idle parent waits for results.
      const continued = (threadId: ThreadId) =>
        Effect.map(orchestrator.getThreadProjection(threadId), (projection) =>
          projection.runs.map((run) => run.manualContinuationOfRunId !== undefined),
        );
      assert.deepEqual(yield* continued(childThreadId), [false, true]);
      assert.deepEqual(yield* continued(grandchildThreadId), [false, true]);
      assert.deepEqual((yield* threadState(parentThreadId)).runs, ["completed"]);
      assert.deepEqual(yield* stoppedTasks, [undefined, undefined]);
      for (const threadId of [parentThreadId, childThreadId]) {
        const [task] = (yield* orchestrator.getThreadProjection(threadId)).subagents;
        assert.isTrue(isOrchestrationV2WorkActive(task!.status));
        assert.equal(task!.completionDelivery?.state, "pending");
      }
      // The grandchild's task was owed to the child again before the child's turn started.
      const eventStore = yield* EventStore.EventStoreV2;
      const firstSequence = (threadId: ThreadId) =>
        eventStore
          .readByCommandId({ commandId: CommandId.make(`${resumeCommandId}:continue:${threadId}`) })
          .pipe(
            Stream.runCollect,
            Effect.map((events) => Math.min(...Array.from(events, (event) => event.sequence))),
          );
      assert.isBelow(yield* firstSequence(grandchildThreadId), yield* firstSequence(childThreadId));

      // A second Resume, or a retry of this one, finds nothing stopped and changes nothing.
      yield* threads.resumeStoppedThread({ threadId: parentThreadId, commandId: resumeCommandId });
      yield* threads.resumeStoppedThread({
        threadId: parentThreadId,
        commandId: CommandId.make("undo-stop:resume-again"),
      });
      assert.deepEqual(yield* continued(childThreadId), [false, true]);
      assert.deepEqual(yield* continued(grandchildThreadId), [false, true]);
    }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "Resume hands the parent the result of a child that finished after the Stop disposed it",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const parentThreadId = ThreadId.make("thread:undo-stop-finished-parent");
      yield* createWatchingThread(parentThreadId, 5);
      yield* send(parentThreadId, "plan", "start_immediately");
      const childThreadId = yield* delegate(parentThreadId, "finishes after the stop");
      const now = yield* DateTime.now;
      const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
      yield* projections.apply({
        id: EventId.make("event:undo-stop-finished-parent:run-completed"),
        type: "run.updated",
        threadId: parentThreadId,
        runId: parentRun.id,
        occurredAt: now,
        payload: { ...parentRun, status: "completed", startedAt: now, completedAt: now },
      });
      const stopCommandId = CommandId.make("undo-stop-finished:stop");
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: stopCommandId,
        threadId: parentThreadId,
      });
      // The child ends its turn before the Stop reaches it.
      const childRun = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
      yield* completeChildRun(childThreadId, childRun, "CHILD_DONE");
      yield* orchestrator.recoverDelegatedTasks;
      const [finished] = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents;
      assert.equal(finished!.status, "completed");
      assert.equal(finished!.completionDelivery?.state, "disposed");
      assert.equal(finished!.stoppedBy, stopCommandId);

      yield* threads.resumeStoppedThread({
        threadId: parentThreadId,
        commandId: CommandId.make("undo-stop-finished:resume"),
      });

      const parent = yield* orchestrator.getThreadProjection(parentThreadId);
      const [owed] = parent.subagents;
      assert.equal(owed!.status, "completed");
      assert.include(owed!.result ?? "", "CHILD_DONE");
      assert.isUndefined(owed!.stoppedBy);
      // The parent's run holds a wake for the result, which the continuation worker sends.
      assert.equal(owed!.completionDelivery?.state, "claimed");
      assert.deepEqual(
        parent.runs.map((run) => [
          run.delegatedCompletion?.disposition,
          run.delegatedCompletion?.delivery?.taskIds,
        ]),
        [["open", [owed!.id]]],
      );
      // The child had nothing left to do, so it was not started again.
      assert.deepEqual((yield* threadState(childThreadId)).runs, ["completed"]);
    }).pipe(Effect.provide(layerTest)),
);

/** An idle parent waiting on one child, the shape the scheduled threads Stop hit were in. */
const idleParentWithChild = (parentThreadId: ThreadId, number: number) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    yield* createWatchingThread(parentThreadId, number);
    yield* send(parentThreadId, "plan", "start_immediately");
    const childThreadId = yield* delegate(parentThreadId, `${parentThreadId} child`);
    const now = yield* DateTime.now;
    const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
    yield* projections.apply({
      id: EventId.make(`event:${parentThreadId}:run-completed`),
      type: "run.updated",
      threadId: parentThreadId,
      runId: parentRun.id,
      occurredAt: now,
      payload: { ...parentRun, status: "completed", startedAt: now, completedAt: now },
    });
    return childThreadId;
  });

const stopTree = (threadId: ThreadId, commandId: CommandId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    yield* orchestrator.dispatch({ type: "thread.stop", commandId, threadId });
    yield* threads.stopDelegatedTasks({ threadId, commandId });
  });

const effectStatus = (commandId: CommandId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly status: string }>`
      SELECT status FROM orchestration_v2_effect_outbox WHERE command_id = ${commandId}
    `;
    return rows.map((row) => row.status);
  });

it.effect(
  "a Stop pressed after Resume, before Resume's walk reaches a task, wins, and a second Resume undoes it",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const parentThreadId = ThreadId.make("thread:stop-resume-stop-race");
      const childThreadId = yield* idleParentWithChild(parentThreadId, 6);
      const firstStop = CommandId.make("stop-resume-stop-race:stop-1");
      yield* stopTree(parentThreadId, firstStop);
      yield* orchestrator.recoverDelegatedTasks;
      assert.deepEqual((yield* threadState(childThreadId)).runs, ["interrupted"]);

      // The user presses Resume, then Stop again before Resume's walk reaches the task.
      const resume = CommandId.make("stop-resume-stop-race:resume");
      yield* orchestrator.dispatch({
        type: "thread.resume",
        commandId: resume,
        threadId: parentThreadId,
      });
      const secondStop = CommandId.make("stop-resume-stop-race:stop-2");
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: secondStop,
        threadId: parentThreadId,
      });
      // The second Stop supersedes the Resume, so its walk never runs.
      assert.deepEqual(yield* effectStatus(resume), ["cancelled"]);
      // Even a walk that started anyway changes nothing, and its continuation is refused.
      yield* threads.resumeStoppedThread({ threadId: parentThreadId, commandId: resume });
      const [interrupted] = (yield* orchestrator.getThreadProjection(childThreadId)).runs;
      const late = yield* Effect.exit(
        orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("stop-resume-stop-race:late-continue"),
          threadId: childThreadId,
          messageId: MessageId.make("message:stop-resume-stop-race:late-continue"),
          text: "",
          attachments: [],
          manualContinuationOfRunId: interrupted!.id,
          stopResume: { commandId: resume },
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "server",
        }),
      );
      assert.isTrue(Exit.isFailure(late));
      yield* threads.stopDelegatedTasks({ threadId: parentThreadId, commandId: secondStop });
      yield* orchestrator.recoverDelegatedTasks;

      assert.deepEqual((yield* threadState(childThreadId)).runs, ["interrupted"]);
      const stopped = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents;
      assert.deepEqual(
        stopped.map((task) => [task.status, task.stoppedBy, task.completionDelivery?.state]),
        [["interrupted", secondStop, "disposed"]],
      );
      assert.deepEqual(
        (yield* orchestrator.getThreadProjection(parentThreadId)).runs.map((run) => [
          run.delegatedCompletion?.disposition,
          run.delegatedCompletion?.reopenedAfterStop,
        ]),
        [["stopped", undefined]],
      );

      // The second Stop is what the user sees, so a second Resume undoes it.
      const secondResume = CommandId.make("stop-resume-stop-race:resume-2");
      yield* orchestrator.dispatch({
        type: "thread.resume",
        commandId: secondResume,
        threadId: parentThreadId,
      });
      yield* threads.resumeStoppedThread({ threadId: parentThreadId, commandId: secondResume });
      assert.deepEqual(
        (yield* orchestrator.getThreadProjection(childThreadId)).runs.map(
          (run) => run.manualContinuationOfRunId !== undefined,
        ),
        [false, true],
      );
      const [reopened] = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents;
      assert.isUndefined(reopened!.stoppedBy);
      assert.equal(reopened!.completionDelivery?.state, "pending");
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a Stop pressed after Resume keeps the thread's own cut-short turn stopped", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const threadId = ThreadId.make("thread:stop-resume-stop-root");
    yield* createWatchingThread(threadId, 7);
    yield* send(threadId, "work", "start_immediately");
    yield* stopTree(threadId, CommandId.make("stop-resume-stop-root:stop-1"));
    assert.deepEqual((yield* threadState(threadId)).runs, ["interrupted"]);
    const resume = CommandId.make("stop-resume-stop-root:resume");
    yield* orchestrator.dispatch({ type: "thread.resume", commandId: resume, threadId });
    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop-resume-stop-root:stop-2"),
      threadId,
    });
    yield* threads.resumeStoppedThread({ threadId, commandId: resume });
    assert.deepEqual((yield* threadState(threadId)).runs, ["interrupted"]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("a task Resume reopened settles when a second Stop interrupts its child again", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const parentThreadId = ThreadId.make("thread:stop-resume-stop-settle");
    const childThreadId = yield* idleParentWithChild(parentThreadId, 8);
    yield* stopTree(parentThreadId, CommandId.make("stop-resume-stop-settle:stop-1"));
    yield* orchestrator.recoverDelegatedTasks;
    const resume = CommandId.make("stop-resume-stop-settle:resume");
    yield* orchestrator.dispatch({
      type: "thread.resume",
      commandId: resume,
      threadId: parentThreadId,
    });
    yield* threads.resumeStoppedThread({ threadId: parentThreadId, commandId: resume });
    const [reopened] = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents;
    assert.isTrue(isOrchestrationV2WorkActive(reopened!.status));

    const secondStop = CommandId.make("stop-resume-stop-settle:stop-2");
    yield* stopTree(parentThreadId, secondStop);
    yield* orchestrator.recoverDelegatedTasks;
    assert.deepEqual(
      (yield* orchestrator.getThreadProjection(childThreadId)).runs.map((run) => run.status),
      ["interrupted", "interrupted"],
    );
    const [settled] = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents;
    assert.deepEqual(
      [settled!.status, settled!.stoppedBy, settled!.completionDelivery?.state],
      ["interrupted", secondStop, "disposed"],
    );
  }).pipe(Effect.provide(layerTest)),
);
