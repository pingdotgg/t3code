import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it, vi } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  type OrchestrationV2Command,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  ThreadWorktreeRestore,
  WorktreeRecreateError,
} from "../workspace/restoreMissingWorktree.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as LegacyV1ThreadImporter from "./legacy/LegacyV1ThreadImporter.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import {
  makeMessage,
  makeProviderSession,
  makeProviderThread,
  makeRun,
  makeThread,
  makeTurnItem,
  messageUpdatedEvent,
  providerThreadUpdatedEvent,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ProviderRuntimeRecovery from "./ProviderRuntimeRecoveryService.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const driver = ProviderDriverKind.make("codex");
const codexInstanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId: codexInstanceId, model: "gpt-5.4" };

const makeStubAdapter = (
  instanceId: ProviderInstanceId,
): ProviderAdapter.ProviderAdapter["Service"] => ({
  instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("ThreadManagementService test does not execute provider turns"),
});

const makeLayer = (options?: {
  readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
  readonly adapters?: ReadonlyArray<ProviderAdapter.ProviderAdapter["Service"]>;
  readonly worktreeRestore?: Layer.Layer<ThreadWorktreeRestore>;
  readonly agentScope?: Layer.Layer<never>;
  readonly runEffectWorker?: boolean;
}) => {
  const layerDb = SqlitePersistence.layerMemory;
  const layerSettings = ServerSettings.layerTest(options?.settings);
  const layerCore = ProviderReplayHarness.layerWithRegistry(
    { name: "thread-management-test" },
    ProviderAdapterRegistry.layerFromAdapters(
      options?.adapters ?? [makeStubAdapter(codexInstanceId)],
    ),
    {
      databaseLayer: layerDb,
      runEffectWorker: options?.runEffectWorker ?? false,
      ...(options?.settings === undefined ? {} : { settings: options.settings }),
    },
  );
  const layerReceipts = CommandReceiptStore.layer.pipe(Layer.provide(layerDb));
  const layerMgmt = Layer.fresh(ThreadManagementService.layerWithLegacyImporter).pipe(
    Layer.provide(
      options?.worktreeRestore === undefined
        ? Layer.mergeAll(layerCore, layerReceipts, layerSettings)
        : Layer.mergeAll(
            layerCore,
            layerReceipts,
            layerSettings,
            LegacyV1ThreadImporter.layer.pipe(Layer.provide(Layer.mergeAll(layerCore, layerDb))),
            options.worktreeRestore,
          ),
    ),
  );
  const base = Layer.mergeAll(layerCore, layerReceipts, layerSettings, layerMgmt).pipe(
    Layer.provideMerge(NodeCrypto.layer),
  );
  return options?.agentScope === undefined ? base : base.pipe(Layer.provide(options.agentScope));
};

it("stamps authoritative provenance on commands that create threads or messages", () => {
  const command: OrchestrationV2Command = {
    type: "thread.create",
    createdBy: "agent",
    creationSource: "mcp",
    commandId: CommandId.make("command:thread-management:create"),
    threadId: ThreadId.make("thread:thread-management:create"),
    projectId: ProjectId.make("project:thread-management"),
    title: "Thread management",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    reviewPullRequest: {
      host: "github.com",
      repository: "acme/app",
      number: 42,
      url: "https://github.com/acme/app/pull/42",
    },
    linkOrigin: { sessionId: "forged", label: "Somewhere else" },
    delegatedFrom: {
      environmentId: EnvironmentId.make("environment:elsewhere"),
      threadId: ThreadId.make("thread:elsewhere"),
      title: "Somewhere else",
    },
    initialMessage: {
      messageId: MessageId.make("message:thread-management:forged"),
      text: "Forged",
      attachments: [],
    },
    workflowRun: {
      environmentId: EnvironmentId.make("environment:elsewhere"),
      runId: "run-1",
      workflow: "fix",
      step: "write",
    },
  };

  const stamped = ThreadManagementService.withCreationProvenance(command, {
    createdBy: "user",
    creationSource: "web",
  });
  expect(stamped).toMatchObject({ createdBy: "user", creationSource: "web" });
  expect(stamped).not.toHaveProperty("reviewPullRequest");
  expect(stamped).not.toHaveProperty("linkOrigin");
  expect(stamped).not.toHaveProperty("delegatedFrom");
  expect(stamped).not.toHaveProperty("initialMessage");
  expect(stamped).not.toHaveProperty("workflowRun");
});

it.effect(
  "refuses continuation dispatch on a project-disabled instance but allows replaying an accepted command",
  () => {
    const projectId = ProjectId.make("project:thread-management:chokepoint");
    const threadId = ThreadId.make("thread:thread-management:chokepoint");
    const instanceId = ProviderInstanceId.make("codex_work");
    const layer = makeLayer({
      adapters: [makeStubAdapter(instanceId)],
      settings: {
        providerInstances: { [instanceId]: { driver: "codex", enabled: true } },
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
        },
      },
    });

    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("command:chokepoint:create"),
        threadId,
        projectId,
        title: "Chokepoint",
        modelSelection: { instanceId, model: "gpt-5.4" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });

      const error = yield* Effect.flip(
        threads.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("command:chokepoint:disabled"),
          threadId,
          messageId: MessageId.make("message:chokepoint:disabled"),
          text: "Background task completed.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        }),
      );
      expect(error).toBeInstanceOf(
        ThreadManagementService.ThreadManagementProviderInstanceDisabledError,
      );
      expect(error).toMatchObject({ projectId, instanceId });
      expect((yield* orchestrator.getThreadProjection(threadId)).runs).toHaveLength(0);

      const replayCommandId = CommandId.make("command:chokepoint:replay");
      yield* receipts.insertIfAbsent({
        commandId: replayCommandId,
        threadId,
        commandType: "message.dispatch",
        acceptedAt: yield* DateTime.now,
        resultSequence: 1,
        status: "accepted",
        error: null,
      });

      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: replayCommandId,
        threadId,
        messageId: MessageId.make("message:chokepoint:replay"),
        text: "Replay accepted.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
    }).pipe(Effect.provide(layer));
  },
);

it.effect.each([
  { label: "fails a send that starts a turn", running: false },
  { label: "still steers a running turn", running: true },
])("sendToThread with an unrecoverable missing worktree $label", ({ running }) => {
  const projectId = ProjectId.make(`project:worktree-gone:${running}`);
  const threadId = ThreadId.make(`thread:worktree-gone:${running}`);
  const layer = makeLayer({
    worktreeRestore: Layer.succeed(ThreadWorktreeRestore, {
      markSetupPending: () => Effect.void,
      pendingSetup: () => Effect.undefined,
      setupDone: () => Effect.void,
      runSetupOnce: (_worktreePath, setup) => setup,
      restoreLeased: () => Effect.void,
      restore: () =>
        Effect.fail(
          new WorktreeRecreateError({
            worktreePath: "/worktrees/gone",
            branch: "t3/gone",
            cause: new Error("branch_checked_out_in_worktree"),
          }),
        ),
    }),
  });

  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;

    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`${threadId}:create`),
      threadId,
      projectId,
      title: "Missing worktree",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: "t3/gone",
      worktreePath: "/worktrees/gone",
      createdBy: "user",
      creationSource: "web",
    });

    if (running) {
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`${threadId}:first`),
        threadId,
        messageId: MessageId.make(`${threadId}:first`),
        text: "Running turn",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const run = projection.runs[0]!;
      const now = yield* DateTime.now;
      const providerThreadId = run.providerThreadId ?? ProviderThreadId.make(`${threadId}:pt`);
      yield* eventSink.write({
        events: [
          {
            id: EventId.make(`${threadId}:run-running`),
            type: "run.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status: "running", startedAt: now },
          },
          {
            id: EventId.make(`${threadId}:turn-running`),
            type: "provider-turn.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: {
              id: ProviderTurnId.make(`${threadId}:turn`),
              providerThreadId,
              nodeId: run.rootNodeId!,
              runAttemptId: run.activeAttemptId,
              nativeTurnRef: null,
              ordinal: 1,
              status: "running",
              startedAt: now,
              completedAt: null,
            },
          },
        ],
      });
    }

    const result = yield* Effect.result(
      threads.sendToThread({
        projectId,
        threadId,
        commandId: CommandId.make(`${threadId}:send`),
        messageId: MessageId.make(`${threadId}:send`),
        text: "Reply with ok.",
        attachments: [],
        mode: "auto",
        createdBy: "agent",
        creationSource: "mcp",
      }),
    );

    if (running) {
      expect(result._tag).toBe("Success");
    } else {
      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        expect(result.failure._tag).toBe("ThreadManagementWorktreeRestoreError");
      }
    }
  }).pipe(Effect.provide(layer));
});

it.effect(
  "waitForThread waits past an ended run for delegated work, not for an independent queued message",
  () => {
    const projectId = ProjectId.make("project:thread-management:wait");
    const parentId = ThreadId.make("thread:thread-management:wait-parent");
    const layer = makeLayer();

    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const now = yield* DateTime.now;

      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("wait:parent:create"),
        threadId: parentId,
        projectId,
        title: "Parent",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("wait:parent:first"),
        threadId: parentId,
        messageId: MessageId.make("wait:parent:first"),
        text: "Delegate work",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("wait:parent:queued"),
        threadId: parentId,
        messageId: MessageId.make("wait:parent:queued"),
        text: "Independent queued send",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      const firstRun = (yield* orchestrator.getThreadProjection(parentId)).runs[0]!;

      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("wait:delegate"),
        parentThreadId: parentId,
        parentRunId: firstRun.id,
        parentNodeId: firstRun.rootNodeId!,
        task: "Do child work",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
        createdBy: "agent",
        creationSource: "mcp",
      });
      const parentAfterDelegate = yield* orchestrator.getThreadProjection(parentId);
      const subagent = parentAfterDelegate.subagents[0]!;
      const childId = subagent.childThreadId!;

      // Parent's first run completes while its delegated child is still running.
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("wait:parent:run1-complete"),
            type: "run.updated",
            threadId: parentId,
            runId: firstRun.id,
            occurredAt: now,
            payload: { ...firstRun, status: "completed", startedAt: now, completedAt: now },
          },
        ],
      });

      // Waiting with untilDelegatedWorkSettled stays open while the child is still running.
      const waiter = yield* threads
        .waitForThread({
          projectId,
          threadId: parentId,
          runId: firstRun.id,
          untilDelegatedWorkSettled: true,
          timeoutMs: 60_000,
        })
        .pipe(Effect.forkChild);
      yield* TestClock.adjust("50 millis");
      expect(waiter.pollUnsafe()).toBeUndefined();

      // Completing the delegated child (without finishing the unrelated queued run) resolves the wait.
      const childRun = (yield* orchestrator.getThreadProjection(childId)).runs[0]!;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("wait:child:complete"),
            type: "run.updated",
            threadId: childId,
            runId: childRun.id,
            occurredAt: now,
            payload: { ...childRun, status: "completed", completedAt: now },
          },
          {
            id: EventId.make("wait:task:complete"),
            type: "subagent.updated",
            threadId: parentId,
            runId: firstRun.id,
            occurredAt: now,
            payload: {
              ...subagent,
              status: "completed",
              result: "Done",
              completedAt: now,
              updatedAt: now,
            },
          },
        ],
      });
      yield* orchestrator.dispatch({
        type: "delegated_task.completion-delivery.dispose",
        commandId: CommandId.make("wait:task:dispose"),
        parentThreadId: parentId,
        taskId: subagent.id,
      });

      const waited = yield* Fiber.join(waiter);
      expect(waited.run?.id).toBe(firstRun.id);
      expect(waited.run?.status).toBe("completed");
    }).pipe(Effect.provide(layer));
  },
);

/** A queued message that Send now moved into the running turn, and named waits on it. */
const promotedMessage = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const sink = yield* EventSink.EventSinkV2;
  const now = yield* DateTime.now;
  const thread = makeThread(ThreadId.make("thread:promoted"), now);
  const active = makeRun(thread.id, RunId.make("active"), now, { status: "running" });
  const original = makeRun(thread.id, RunId.make("original"), now, {
    ordinal: 2,
    status: "cancelled",
    startedAt: null,
    completedAt: now,
  });
  const message = makeMessage(thread.id, original.userMessageId, now, {
    role: "user",
    runId: active.id,
  });
  const steer = {
    id: IdAllocator.derive.userTurnItem({ messageId: message.id }),
    type: "user_message",
    threadId: thread.id,
    runId: active.id,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "pending",
    title: null,
    createdBy: "user",
    creationSource: "web",
    messageId: message.id,
    inputIntent: "promoted_queued_to_steer",
    text: message.text,
    attachments: [],
    startedAt: now,
    completedAt: null,
    updatedAt: now,
  } satisfies OrchestrationV2TurnItem;
  yield* sink.write({
    events: [
      threadCreatedEvent("thread", thread),
      runEvent("active", "run.created", active),
      runEvent("original", "run.created", original),
      messageUpdatedEvent("promoted", message),
      turnItemUpdatedEvent("steer", steer),
    ],
  });
  const wait = Effect.fnUntraced(function* (
    options: Pick<
      Parameters<typeof threads.waitForThread>[0],
      "questionCursor" | "untilDelegatedWorkSettled" | "untilStarted"
    > = {},
  ) {
    const waiter = yield* threads
      .waitForThread({
        threadId: thread.id,
        projectId: thread.projectId,
        runId: original.id,
        timeoutMs: 15_000,
        ...options,
      })
      .pipe(Effect.forkChild);
    yield* TestClock.adjust(0);
    return waiter;
  });
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const hasUnreadSteer = orchestrator.hasUnreadSteer;
  const sawUnread = yield* Deferred.make<void>();
  vi.spyOn(orchestrator, "hasUnreadSteer").mockImplementation((...args) =>
    hasUnreadSteer(...args).pipe(
      Effect.tap((unread) => (unread ? Deferred.succeed(sawUnread, undefined) : Effect.void)),
    ),
  );
  const retry = makeRun(active.threadId, RunId.make("retry"), now, {
    ordinal: 3,
    userMessageId: message.id,
    status: "queued",
  });
  const requeue = sink.write({
    events: [
      runEvent("retry", "run.created", retry),
      messageUpdatedEvent("requeued", { ...message, runId: retry.id }),
      turnItemUpdatedEvent("steer-requeued", {
        ...steer,
        runId: retry.id,
        inputIntent: "queued_turn",
      }),
    ],
  });
  const endHost = sink.write({
    events: [
      runEvent("active-done", "run.updated", { ...active, status: "completed", completedAt: now }),
    ],
  });
  const endRetry = sink.write({
    events: [
      runEvent("retry-done", "run.updated", {
        ...retry,
        status: "completed",
        startedAt: now,
        completedAt: now,
      }),
    ],
  });
  return {
    sink,
    now,
    active,
    steer,
    wait,
    retry,
    requeue,
    endHost,
    endRetry,
    sawUnread: Deferred.await(sawUnread),
  };
});

it.effect.each([
  { label: "", options: {} },
  { label: " when its question cursor changed", options: { questionCursor: "answered" } },
])("waitForThread holds an ended host for its unread promoted message$label", ({ options }) =>
  Effect.gen(function* () {
    const { wait, retry, requeue, endHost, endRetry, sawUnread } = yield* promotedMessage;
    yield* endHost;
    const waiter = yield* wait(options);
    const premature = yield* Effect.raceFirst(Fiber.join(waiter), sawUnread);
    expect(premature).toBeUndefined();
    yield* requeue;
    yield* endRetry;
    expect(yield* Fiber.join(waiter)).toMatchObject({ timedOut: false, run: { id: retry.id } });
  }).pipe(Effect.provide(makeLayer())),
);

it.effect("waitForThread untilStarted settles on an ended host with an unread message", () =>
  Effect.gen(function* () {
    const { wait, active, endHost } = yield* promotedMessage;
    yield* endHost;
    const waiter = yield* wait({ untilStarted: true });
    yield* TestClock.adjust(15_000);
    expect(yield* Fiber.join(waiter)).toMatchObject({ timedOut: false, run: { id: active.id } });
  }).pipe(Effect.provide(makeLayer())),
);

it.effect("waitForThread sees a declined promoted message cancelled while its host runs", () =>
  Effect.gen(function* () {
    const { sink, now, wait, retry, requeue } = yield* promotedMessage;
    const waiter = yield* wait();
    yield* requeue;
    yield* sink.write({
      events: [
        runEvent("retry-cancelled", "run.updated", {
          ...retry,
          status: "cancelled",
          completedAt: now,
        }),
      ],
    });
    expect(yield* Fiber.join(waiter)).toMatchObject({
      timedOut: false,
      run: { id: retry.id, status: "cancelled" },
    });
  }).pipe(Effect.provide(makeLayer())),
);

it.effect(
  "waitForThread follows a promoted message back to the queue when steering is declined",
  () =>
    Effect.gen(function* () {
      const { wait, retry, requeue, endHost, endRetry } = yield* promotedMessage;
      const waiter = yield* wait({ untilDelegatedWorkSettled: true });
      yield* requeue;
      yield* endHost;
      yield* endRetry;
      const waited = yield* Fiber.join(waiter);
      expect(waited.run?.id).toBe(retry.id);
      expect(waited.resultRun?.id).toBe(retry.id);
    }).pipe(Effect.provide(makeLayer())),
);

it.effect("waitForThread settles once Stop discards the promoted message's unread steer", () =>
  Effect.gen(function* () {
    const { sink, now, active, steer, wait, sawUnread } = yield* promotedMessage;
    const waiter = yield* wait({ untilDelegatedWorkSettled: true });
    yield* sink.write({
      events: [
        runEvent("active-stopped", "run.updated", {
          ...active,
          status: "interrupted",
          completedAt: now,
        }),
      ],
    });
    yield* sawUnread;
    yield* sink.write({
      events: [
        turnItemUpdatedEvent("steer-discarded", {
          ...steer,
          status: "cancelled",
          completedAt: now,
        }),
      ],
    });
    const waited = yield* Fiber.join(waiter);
    expect(waited).toMatchObject({ timedOut: false, resultRun: { id: active.id } });
  }).pipe(Effect.provide(makeLayer())),
);

it.effect(
  "waitForThread holds a run whose awaited command a restart cut after a later message",
  () =>
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const sink = yield* EventSink.EventSinkV2;
      const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
      const now = yield* DateTime.now;
      const thread = makeThread(ThreadId.make("thread:restart-wait"), now);
      const session = makeProviderSession(ProviderSessionId.make("session:restart-wait"), now);
      const providerThreadId = ProviderThreadId.make("provider-thread:restart-wait");
      const awaiting = makeRun(thread.id, RunId.make("awaiting"), now, { providerThreadId });
      const later = makeRun(thread.id, RunId.make("later"), now, { ordinal: 2, providerThreadId });
      yield* sink.write({
        events: [
          threadCreatedEvent("thread", thread),
          {
            id: EventId.make("session"),
            type: "provider-session.attached",
            threadId: thread.id,
            driver: session.driver,
            providerInstanceId: session.providerInstanceId,
            occurredAt: now,
            payload: session,
          },
          ...[awaiting, later].flatMap((run) => [
            runEvent(`run:${run.id}`, "run.created", run),
            messageUpdatedEvent(
              `message:${run.id}`,
              makeMessage(thread.id, run.userMessageId, now, { role: "user", runId: run.id }),
            ),
          ]),
          providerThreadUpdatedEvent(
            "roster",
            makeProviderThread(thread.id, providerThreadId, now, {
              providerSessionId: session.id,
              nativeThreadRef: { driver, nativeId: "native-thread", strength: "strong" },
              lastRunOrdinal: 2,
              pendingBackgroundTasks: [
                { taskId: "build", kind: "command", awaited: true, runId: awaiting.id },
              ],
            }),
          ),
        ],
      });
      const wait = threads.waitForThread({
        threadId: thread.id,
        projectId: thread.projectId,
        runId: awaiting.id,
        untilDelegatedWorkSettled: true,
        timeoutMs: 15_000,
      });
      const waiter = yield* wait.pipe(Effect.forkChild);
      yield* TestClock.adjust(0);

      yield* recovery.reconcile("startup");
      yield* TestClock.adjust(15_000);

      // The restart continuation, still to run, restarts the command and gives the final reply.
      const waited = yield* Fiber.join(waiter);
      expect(waited.resultRun?.id).toBeUndefined();
      expect(waited.timedOut).toBe(true);

      const continuation = makeRun(thread.id, RunId.make("continuation"), now, {
        ordinal: 3,
        providerThreadId,
        restartContinuationOfRunId: later.id,
      });
      yield* sink.commitCommand({
        commandId: CommandId.make("continued"),
        threadId: thread.id,
        commandType: "message.dispatch",
        acceptedAt: now,
        events: [runEvent("run:continuation", "run.created", continuation)],
        effects: [],
        cancelUnsettledEffects: {
          effectTypes: ["provider-runtime.continue"],
          reason: "The continuation ran.",
        },
      });
      expect((yield* wait).resultRun?.id).toBe(continuation.id);

      // Claude reports each stopped shell after resuming. Those wakes have no report of their own.
      const wakes = ["wake-1", "wake-2"].map((id, index) =>
        makeRun(thread.id, RunId.make(id), now, { ordinal: 4 + index, providerThreadId }),
      );
      const reply = (run: typeof continuation, text: string) =>
        turnItemUpdatedEvent(
          `reply:${run.id}`,
          makeTurnItem(thread.id, TurnItemId.make(`reply:${run.id}`), now, {
            type: "assistant_message",
            messageId: MessageId.make(`answer:${run.id}`),
            runId: run.id,
            text,
            streaming: false,
          }),
        );
      yield* sink.write({
        events: [
          reply(continuation, "FINAL"),
          ...wakes.flatMap((wake) => [
            runEvent(`run:${wake.id}`, "run.created", wake),
            messageUpdatedEvent(
              `message:${wake.id}`,
              makeMessage(thread.id, wake.userMessageId, now, {
                role: "user",
                runId: wake.id,
                notification: {
                  source: { kind: "background_task" },
                  outcome: "updated",
                  summary: "Background activity updated",
                },
              }),
            ),
          ]),
        ],
      });
      const named = yield* wait;
      yield* sink.write({ events: wakes.map((wake) => reply(wake, "  ")) });
      const waitUnscoped = threads.waitForThread({
        threadId: thread.id,
        projectId: thread.projectId,
        untilDelegatedWorkSettled: true,
        timeoutMs: 1000,
      });
      const unscoped = yield* waitUnscoped;
      expect([named.resultRun?.id, unscoped.resultRun?.id]).toEqual([
        continuation.id,
        continuation.id,
      ]);

      // A question steered into the last wake went unanswered; FINAL is not its answer.
      yield* sink.write({
        events: [
          messageUpdatedEvent(
            "steer",
            makeMessage(thread.id, MessageId.make("steer"), now, {
              role: "user",
              runId: RunId.make("wake-2"),
            }),
          ),
        ],
      });
      expect((yield* waitUnscoped).resultRun?.id).toBe("wake-2");
    }).pipe(Effect.provide(makeLayer())),
);

it.effect("forceStopThread refuses once a newer run has started without killing anything", () => {
  const projectId = ProjectId.make("project:thread-management:force-stop");
  const threadId = ThreadId.make("thread:thread-management:force-stop");
  let killed = false;
  const layer = makeLayer({
    agentScope: Layer.succeed(AgentScope, {
      ...AgentScope.defaultValue(),
      kill: () => Effect.sync(() => (killed = true)),
    }),
  });

  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const now = yield* DateTime.now;

    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("force-stop:create"),
      threadId,
      projectId,
      title: "Force stop",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("force-stop:run1"),
      threadId,
      messageId: MessageId.make("force-stop:run1"),
      text: "First run",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const run1 = (yield* orchestrator.getThreadProjection(threadId)).runs[0]!;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("force-stop:run1-done"),
          type: "run.updated",
          threadId,
          runId: run1.id,
          occurredAt: now,
          payload: { ...run1, status: "completed", completedAt: now },
        },
      ],
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("force-stop:run2"),
      threadId,
      messageId: MessageId.make("force-stop:run2"),
      text: "Newer run",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });

    const error = yield* Effect.flip(threads.forceStopThread({ threadId, runId: run1.id }));
    expect(error.reason).toBe("superseded");
    expect(killed).toBe(false);
  }).pipe(Effect.provide(layer));
});

it.effect("item, timeline and transcript reads carry a running command's live output", () => {
  const projectId = ProjectId.make("project:thread-management:live-output");
  const threadId = ThreadId.make("thread:thread-management:live-output");
  const itemId = TurnItemId.make("item:thread-management:live-output");
  const layer = makeLayer();

  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const hub = yield* CommandOutputHub.CommandOutputHub;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const now = yield* DateTime.now;

    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`${threadId}:create`),
      threadId,
      projectId,
      title: "Live output",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });

    const command: OrchestrationV2TurnItem = {
      id: itemId,
      threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: "running",
      title: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "command_execution",
      input: "serve",
      output: "starting\n",
    };
    yield* eventSink.write({
      events: [
        {
          id: EventId.make(`${threadId}:item`),
          type: "turn-item.updated",
          threadId,
          occurredAt: now,
          payload: command,
        },
      ],
    });
    yield* hub.append({ threadId, itemId, chunk: "starting\nready\n" });

    const outputOf = (item: OrchestrationV2TurnItem | null | undefined) =>
      item?.type === "command_execution" ? item.output : undefined;
    expect(outputOf((yield* threads.getTurnItem({ threadId, itemId })).item)).toBe(
      "starting\nready\n",
    );
    const page = yield* threads.getTimelinePage(threadId, { view: "activity", limit: 10 });
    expect(outputOf(page.items[0]?.item)).toBe("starting\nready\n");
    const transcript = yield* threads.getThreadTranscript(threadId);
    expect(outputOf(transcript.items[0]?.item)).toBe("starting\nready\n");
  }).pipe(
    Effect.provide(layer),
    Effect.provideService(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(EnvironmentId.make("environment:live-output")),
    }),
  );
});

// regression: #30653 Stop walked finished tasks oldest first and timed out before the running ones
it.effect("Stop reaches a running delegated task before older finished ones", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const threadLocks = yield* ThreadCommandExecutor.ThreadCommandExecutor;
    const parentId = ThreadId.make("thread:stop-finished-first:parent");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("stop-finished-first:create"),
      threadId: parentId,
      projectId: ProjectId.make("project:stop-finished-first"),
      title: "Parent",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("stop-finished-first:message"),
      threadId: parentId,
      messageId: MessageId.make("stop-finished-first:message"),
      text: "Delegate work",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    const parentRun = (yield* orchestrator.getThreadProjection(parentId)).runs[0]!;
    const delegate = Effect.fnUntraced(function* (
      name: string,
      from = { threadId: parentId, run: parentRun },
    ) {
      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make(`stop-finished-first:${name}`),
        parentThreadId: from.threadId,
        parentRunId: from.run.id,
        parentNodeId: from.run.rootNodeId!,
        task: name,
        title: name,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "settled_only",
        createdBy: "agent",
        creationSource: "mcp",
      });
      const { subagents } = yield* orchestrator.getThreadProjection(from.threadId);
      const task = subagents.find((candidate) => candidate.title === name)!;
      const run = (yield* orchestrator.getThreadProjection(task.childThreadId!)).runs[0]!;
      return { task, run, threadId: task.childThreadId! };
    });

    const now = yield* DateTime.now;
    const end = (
      { task, run, threadId }: Effect.Success<ReturnType<typeof delegate>>,
      status: "completed" | "failed" | "cancelled",
    ) =>
      eventSink.write({
        events: [
          {
            id: EventId.make(`stop-finished-first:${task.title}:run`),
            type: "run.updated",
            threadId,
            runId: run.id,
            occurredAt: now,
            payload: { ...run, status, startedAt: now, completedAt: now },
          },
          {
            id: EventId.make(`stop-finished-first:${task.title}:task`),
            type: "subagent.updated",
            threadId: parentId,
            runId: parentRun.id,
            occurredAt: now,
            payload: { ...task, status, result: "Ended.", completedAt: now },
          },
        ],
      });

    const finished = yield* delegate("finished");
    yield* end(finished, "failed");
    const limited = yield* delegate("limited");
    yield* end(limited, "failed");
    const resetAt = DateTime.formatIso(DateTime.add(now, { hours: 1 }));
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("stop-finished-first:limited:error"),
          type: "turn-item.updated",
          threadId: limited.threadId,
          runId: limited.run.id,
          occurredAt: now,
          payload: {
            id: TurnItemId.make("stop-finished-first:limited:error"),
            type: "error",
            threadId: limited.threadId,
            runId: limited.run.id,
            nodeId: limited.run.rootNodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 100,
            status: "failed",
            title: "Provider error",
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            failure: {
              class: "usage_limit",
              message: "Usage limit reached.",
              code: null,
              retryable: null,
              resetAt,
            },
          },
        },
      ],
    });
    const restarting = yield* delegate("restarting");
    yield* end(restarting, "cancelled");
    yield* outbox.enqueue([
      {
        id: `effect:restart-continuation:${restarting.run.id}`,
        commandId: CommandId.make("stop-finished-first:restart"),
        threadId: restarting.threadId,
        request: { type: "provider-runtime.continue", sourceRunId: restarting.run.id },
      },
    ]);
    const cancelledQueue = yield* delegate("cancelled queue");
    yield* end(cancelledQueue, "completed");
    const queuedRunId = RunId.make("stop-finished-first:queued-run");
    yield* eventSink.write({
      events: [
        {
          id: EventId.make("stop-finished-first:queued-run"),
          type: "run.updated",
          threadId: cancelledQueue.threadId,
          runId: queuedRunId,
          occurredAt: now,
          payload: {
            ...cancelledQueue.run,
            id: queuedRunId,
            ordinal: cancelledQueue.run.ordinal + 1,
            status: "cancelled",
            startedAt: null,
            completedAt: now,
          },
        },
      ],
    });
    const coordinator = yield* delegate("coordinator");
    const grandchild = yield* delegate("grandchild", coordinator);
    yield* end(coordinator, "completed");
    yield* TestClock.adjust("1 second");
    const running = yield* delegate("running");

    const firstReached = yield* orchestrator.streamDomainEvents.pipe(
      Stream.filter(
        ({ threadId }) => threadId === finished.threadId || threadId === running.threadId,
      ),
      Stream.map(({ threadId }) => (threadId === running.threadId ? "running" : "finished")),
      Stream.take(1),
      Stream.runCollect,
      Effect.forkScoped({ startImmediately: true }),
    );
    // Nothing there can still run, so its busy thread must not delay the Stop.
    yield* threadLocks.withLock(
      cancelledQueue.threadId,
      threads.stopDelegatedTasks({
        threadId: parentId,
        commandId: CommandId.make("stop-finished-first:stop"),
      }),
    );
    expect(yield* Fiber.join(firstReached)).toEqual(["running"]);

    const stopRequests = Effect.fnUntraced(function* (threadId: ThreadId) {
      const { turnItems } = yield* orchestrator.getThreadProjection(threadId);
      return turnItems.filter((item) => item.type === "run_interrupt_request").length;
    });
    expect(yield* stopRequests(finished.threadId)).toBe(0);
    // A running task below a finished one, and a usage limit that would resume by itself.
    expect(yield* stopRequests(grandchild.threadId)).toBe(1);
    expect(yield* stopRequests(restarting.threadId)).toBe(1);
    expect(
      (yield* orchestrator.getThreadProjection(limited.threadId)).thread.limitRecovery,
    ).toMatchObject({ runId: limited.run.id, autoResume: false });
  }).pipe(
    Effect.scoped,
    Effect.provide(makeLayer().pipe(Layer.provideMerge(ThreadCommandExecutor.layer))),
  ),
);

// regression: #30653 every attempt waited for the first held child, so its siblings kept running
it.effect("a held delegated task delays only the next run, which says so until the Stop ends", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const threadLocks = yield* ThreadCommandExecutor.ThreadCommandExecutor;
    const parentId = ThreadId.make("thread:stop-held:parent");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("stop-held:create"),
      threadId: parentId,
      projectId: ProjectId.make("project:stop-held"),
      title: "Parent",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    const send = (name: string) =>
      orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`stop-held:${name}`),
        threadId: parentId,
        messageId: MessageId.make(`stop-held:${name}`),
        text: name,
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
    yield* send("work");
    const delegate = Effect.fnUntraced(function* (name: string, from: ThreadId) {
      const run = (yield* orchestrator.getThreadProjection(from)).runs[0]!;
      yield* orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make(`stop-held:${name}`),
        parentThreadId: from,
        parentRunId: run.id,
        parentNodeId: run.rootNodeId!,
        task: name,
        title: name,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "settled_only",
        createdBy: "agent",
        creationSource: "mcp",
      });
      const { subagents } = yield* orchestrator.getThreadProjection(from);
      return subagents.find((task) => task.title === name)!.childThreadId!;
    });
    const held = yield* delegate("held", parentId);
    const heldGrandchild = yield* delegate("held grandchild", held);
    // The walk lists tasks by start time, so the held one comes first.
    yield* TestClock.adjust("1 second");
    const free = yield* delegate("free", parentId);
    const freeGrandchild = yield* delegate("free grandchild", free);

    const locked = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    yield* threadLocks
      .withLock(
        held,
        Deferred.succeed(locked, undefined).pipe(Effect.andThen(Deferred.await(release))),
      )
      .pipe(Effect.forkScoped);
    yield* Deferred.await(locked);

    yield* orchestrator.dispatch({
      type: "thread.stop",
      commandId: CommandId.make("stop-held:stop"),
      threadId: parentId,
    });
    yield* send("replacement");
    const replacement = (yield* orchestrator.getThreadProjection(parentId)).runs.at(-1)!;
    const status = (threadId: ThreadId) =>
      orchestrator
        .getThreadProjection(threadId)
        .pipe(Effect.map(({ runs }) => runs.map((run) => run.status).join()));

    const noticeShown = orchestrator
      .getThreadProjection(parentId)
      .pipe(Effect.map(({ thread }) => thread.delegatedStopPending ?? false));

    const starts: Array<{ readonly held: string; readonly notice: boolean }> = [];
    const secondAttempt = yield* Deferred.make<void>();
    const layerExecutor = Layer.succeed(EffectWorker.OrchestrationEffectExecutorV2, {
      execute: (effect, options) => {
        if (effect.request.type === "delegated-tasks.stop") {
          return Effect.andThen(
            effect.attemptCount === 2 ? Deferred.succeed(secondAttempt, undefined) : Effect.void,
            threads.runDelegatedStopEffect({
              threadId: effect.threadId,
              commandId: effect.commandId,
              attempt: effect.attemptCount,
              willRetry: options!.willRetry,
            }),
          ).pipe(Effect.orDie);
        }
        return effect.request.type === "provider-turn.start" &&
          effect.request.runId === replacement.id
          ? Effect.all({ held: status(held), notice: noticeShown }).pipe(
              Effect.map((start) => {
                starts.push(start);
              }),
              Effect.orDie,
            )
          : Effect.void;
      },
    });
    const layerWorker = EffectWorker.layerWithOptions({ workerId: "stop-held" }).pipe(
      Layer.provide(Layer.merge(Layer.succeed(EffectOutbox.EffectOutboxV2, outbox), layerExecutor)),
    );
    const stopped = new Map(
      [free, freeGrandchild, heldGrandchild].map((id) => [id, Deferred.makeUnsafe<void>()]),
    );
    const noticed = yield* Deferred.make<void>();
    yield* orchestrator.streamDomainEvents.pipe(
      Stream.runForEach((event) => {
        const done =
          event.type === "run.updated" && event.payload.status === "interrupted"
            ? stopped.get(event.threadId)
            : event.type === "thread.metadata-updated" && event.payload.delegatedStopPending
              ? noticed
              : undefined;
        return done === undefined ? Effect.void : Deferred.succeed(done, undefined);
      }),
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* Effect.gen(function* () {
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const firstAttempt = yield* Effect.forkChild(worker.drain());
      yield* Deferred.await(stopped.get(free)!);
      expect(yield* noticeShown).toBe(false);
      yield* TestClock.adjust("5 seconds");
      yield* Deferred.await(noticed);
      yield* Deferred.await(stopped.get(freeGrandchild)!);
      yield* Deferred.await(stopped.get(heldGrandchild)!);
      expect(yield* status(held)).toBe("starting");

      // The first attempt runs into its deadline with the task still held.
      yield* TestClock.adjust("25 seconds");
      yield* Fiber.join(firstAttempt);
      expect(yield* noticeShown).toBe(true);
      expect(starts).toEqual([]);

      yield* TestClock.adjust("1 second");
      const retry = yield* Effect.forkChild(worker.drain());
      yield* Deferred.await(secondAttempt);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(retry);
      expect(starts).toEqual([{ held: "interrupted", notice: false }]);
    }).pipe(Effect.provide(layerWorker));
  }).pipe(
    Effect.scoped,
    Effect.provide(makeLayer().pipe(Layer.provideMerge(ThreadCommandExecutor.layer))),
  ),
);
