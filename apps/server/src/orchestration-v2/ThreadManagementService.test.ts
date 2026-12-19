import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import {
  botThreadId,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  type OrchestrationV2ArchiveOlderThreadsResult,
  type OrchestrationV2ArchiveOlderThreadsTarget,
  type OrchestrationV2Command,
  type OrchestrationV2Subagent,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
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
import * as EventSink from "./EventSink.ts";
import * as LegacyV1ThreadImporter from "./legacy/LegacyV1ThreadImporter.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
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

it.effect(
  "archiveOlderThreads counts and archives older settled threads beyond the shell cut while skipping protected threads",
  () => {
    const projectA = ProjectId.make("project:bulk-archive:a");
    const projectB = ProjectId.make("project:bulk-archive:b");
    const scratchProject = ProjectId.make("project:bulk-archive:scratch");
    const layer = makeLayer();

    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const baseMs = Date.parse("2026-06-01T12:00:00.000Z");
      const atOffsetMinutes = (minutes: number) => DateTime.makeUnsafe(baseMs + minutes * 60_000);

      const createAndSettle = (input: {
        readonly id: string;
        readonly projectId: ProjectId;
        readonly settledAt: DateTime.Utc;
        readonly createdBy?: "user" | "agent";
      }) =>
        Effect.gen(function* () {
          const threadId = ThreadId.make(input.id);
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`create:${input.id}`),
            threadId,
            projectId: input.projectId,
            title: input.id,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: input.createdBy ?? "user",
            creationSource: input.createdBy === "agent" ? "mcp" : "web",
          });
          yield* orchestrator.dispatch({
            type: "thread.settle",
            commandId: CommandId.make(`settle:${input.id}`),
            threadId,
            settledAt: input.settledAt,
          });
          return threadId;
        });

      const newerId = yield* createAndSettle({
        id: "settled-newer",
        projectId: projectA,
        settledAt: atOffsetMinutes(100),
      });
      const anchorTime = atOffsetMinutes(80);
      const tieBeforeAnchorId = yield* createAndSettle({
        id: "settled-anchor-a",
        projectId: projectA,
        settledAt: anchorTime,
      });
      const anchorId = yield* createAndSettle({
        id: "settled-anchor-m",
        projectId: projectA,
        settledAt: anchorTime,
      });
      const tieAfterAnchorId = yield* createAndSettle({
        id: "settled-anchor-z",
        projectId: projectB,
        settledAt: anchorTime,
      });

      const bulkOlderIds: ThreadId[] = [];
      for (let i = 0; i < 30; i += 1) {
        const id = yield* createAndSettle({
          id: `settled-old-${String(i).padStart(2, "0")}`,
          projectId: i % 2 === 0 ? projectA : projectB,
          settledAt: atOffsetMinutes(60 - i),
        });
        bulkOlderIds.push(id);
      }

      const scratchUserId = yield* createAndSettle({
        id: "settled-scratch-user",
        projectId: scratchProject,
        settledAt: atOffsetMinutes(20),
        createdBy: "user",
      });
      const scratchAgentId = yield* createAndSettle({
        id: "settled-scratch-agent",
        projectId: scratchProject,
        settledAt: atOffsetMinutes(19),
        createdBy: "agent",
      });
      const botId = yield* createAndSettle({
        id: botThreadId(EnvironmentId.make("env-test")),
        projectId: projectA,
        settledAt: atOffsetMinutes(18),
      });

      // Older settled thread that started a live run.
      const runningOlderId = yield* createAndSettle({
        id: "settled-old-running",
        projectId: projectA,
        settledAt: atOffsetMinutes(15),
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("run:settled-old-running"),
        threadId: runningOlderId,
        messageId: MessageId.make("msg:settled-old-running"),
        text: "Still working",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("evt:resettled-running"),
            type: "thread.settled",
            threadId: runningOlderId,
            occurredAt: atOffsetMinutes(15),
            payload: {
              ...(yield* orchestrator.getThreadProjection(runningOlderId)).thread,
              settledOverride: "settled",
              settledAt: atOffsetMinutes(15),
            },
          },
        ],
      });

      // Older settled thread with a running app-owned delegated task.
      const delegatedOlderId = yield* createAndSettle({
        id: "settled-old-delegated",
        projectId: projectB,
        settledAt: atOffsetMinutes(14),
      });
      const delegatedSubagent: OrchestrationV2Subagent = {
        id: NodeId.make("subagent:bulk-archive"),
        threadId: delegatedOlderId,
        runId: null,
        parentNodeId: NodeId.make("node:bulk-archive"),
        origin: "app_owned",
        createdBy: "agent",
        driver,
        providerInstanceId: codexInstanceId,
        providerThreadId: null,
        childThreadId: ThreadId.make("child:bulk-archive"),
        nativeTaskRef: null,
        prompt: "Delegated task",
        title: "Delegated task",
        model: "gpt-5.4",
        status: "running",
        startedAt: atOffsetMinutes(14),
        completedAt: null,
        updatedAt: atOffsetMinutes(14),
        result: null,
      };
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("evt:delegated-older"),
            type: "subagent.updated",
            threadId: delegatedOlderId,
            occurredAt: atOffsetMinutes(14),
            payload: delegatedSubagent,
          },
        ],
      });

      // Older settled thread that is currently snoozed (belongs in Snoozed, not Settled).
      const snoozedOlderId = yield* createAndSettle({
        id: "settled-old-snoozed",
        projectId: projectA,
        settledAt: atOffsetMinutes(13),
      });
      const now = yield* DateTime.now;
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("evt:snoozed-older"),
            type: "thread.snoozed",
            threadId: snoozedOlderId,
            occurredAt: now,
            payload: {
              ...(yield* orchestrator.getThreadProjection(snoozedOlderId)).thread,
              snoozedUntil: DateTime.add(now, { hours: 4 }),
            },
          },
        ],
      });

      const targetAllProjects = {
        type: "settled_before" as const,
        before: { settledAt: DateTime.formatIso(anchorTime), threadId: anchorId },
        anchorThreadId: anchorId,
        excludedProjectIds: [scratchProject],
      };
      const dryRunProjects = yield* threads.archiveOlderThreads({
        dryRun: true,
        target: targetAllProjects,
      });
      expect(dryRunProjects).toEqual({
        dryRun: true,
        eligibleCount: 31,
        archivedCount: 0,
        skipped: { running: 1, delegatedTasks: 1, pinned: 0, unavailable: 0 },
        anchorStatus: "eligible",
        anchorArchived: false,
      });

      const dryRunScratchHidden = yield* threads.archiveOlderThreads({
        dryRun: true,
        target: {
          type: "settled_before",
          before: { settledAt: DateTime.formatIso(anchorTime), threadId: anchorId },
          projectIds: [scratchProject],
          excludeAgentCreated: true,
        },
      });
      expect(dryRunScratchHidden.eligibleCount).toBe(1);

      const dryRunScratchAll = yield* threads.archiveOlderThreads({
        dryRun: true,
        target: {
          type: "settled_before",
          before: { settledAt: DateTime.formatIso(anchorTime), threadId: anchorId },
          projectIds: [scratchProject],
          excludeAgentCreated: false,
        },
      });
      expect(dryRunScratchAll.eligibleCount).toBe(2);

      const executed = yield* threads.archiveOlderThreads({
        dryRun: false,
        target: { ...targetAllProjects, includeAnchor: false },
      });
      expect(executed).toEqual({
        dryRun: false,
        eligibleCount: 31,
        archivedCount: 31,
        skipped: { running: 1, delegatedTasks: 1, pinned: 0, unavailable: 0 },
        anchorStatus: "eligible",
        anchorArchived: false,
      });

      expect(
        (yield* orchestrator.getThreadProjection(tieAfterAnchorId)).thread.archivedAt,
      ).not.toBeNull();
      expect(
        (yield* orchestrator.getThreadProjection(bulkOlderIds[0]!)).thread.archivedAt,
      ).not.toBeNull();
      expect(
        (yield* orchestrator.getThreadProjection(bulkOlderIds[29]!)).thread.archivedAt,
      ).not.toBeNull();

      for (const keptId of [
        newerId,
        tieBeforeAnchorId,
        anchorId,
        scratchUserId,
        scratchAgentId,
        botId,
        runningOlderId,
        delegatedOlderId,
        snoozedOlderId,
      ]) {
        expect((yield* orchestrator.getThreadProjection(keptId)).thread.archivedAt).toBeNull();
      }

      const executedWithAnchor = yield* threads.archiveOlderThreads({
        dryRun: false,
        target: { ...targetAllProjects, includeAnchor: true },
      });
      expect(executedWithAnchor).toEqual({
        dryRun: false,
        eligibleCount: 1,
        archivedCount: 1,
        skipped: { running: 1, delegatedTasks: 1, pinned: 0, unavailable: 0 },
        anchorStatus: "eligible",
        anchorArchived: true,
      });
      expect((yield* orchestrator.getThreadProjection(anchorId)).thread.archivedAt).not.toBeNull();

      // Reverse state: bulk-archived threads remain recoverable via thread.unarchive.
      yield* orchestrator.dispatch({
        type: "thread.unarchive",
        commandId: CommandId.make("unarchive:bulk-older-0"),
        threadId: bulkOlderIds[0]!,
      });
      expect(
        (yield* orchestrator.getThreadProjection(bulkOlderIds[0]!)).thread.archivedAt,
      ).toBeNull();
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "archiveOlderThreads with a limit continues each call after the last one's threads",
  () => {
    const projectId = ProjectId.make("project:bulk-archive:batches");
    const layer = makeLayer();

    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const baseMs = Date.parse("2026-06-01T12:00:00.000Z");
      const atOffsetMinutes = (minutes: number) => DateTime.makeUnsafe(baseMs + minutes * 60_000);
      const createAndSettle = (id: string, settledAt: DateTime.Utc) =>
        Effect.gen(function* () {
          const threadId = ThreadId.make(id);
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`create:${id}`),
            threadId,
            projectId,
            title: id,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          });
          yield* orchestrator.dispatch({
            type: "thread.settle",
            commandId: CommandId.make(`settle:${id}`),
            threadId,
            settledAt,
          });
          return threadId;
        });

      const anchorTime = atOffsetMinutes(80);
      const anchorId = yield* createAndSettle("batch-anchor", anchorTime);
      const olderIds: ThreadId[] = [];
      for (let i = 0; i < 7; i += 1) {
        olderIds.push(yield* createAndSettle(`batch-old-${i}`, atOffsetMinutes(70 - i)));
      }
      const runningId = olderIds[2]!;
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("batch:run"),
        threadId: runningId,
        messageId: MessageId.make("batch:msg"),
        text: "Still working",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("evt:batch-resettled-running"),
            type: "thread.settled",
            threadId: runningId,
            occurredAt: atOffsetMinutes(68),
            payload: {
              ...(yield* orchestrator.getThreadProjection(runningId)).thread,
              settledOverride: "settled",
              settledAt: atOffsetMinutes(68),
            },
          },
        ],
      });

      const results: OrchestrationV2ArchiveOlderThreadsResult[] = [];
      let target: OrchestrationV2ArchiveOlderThreadsTarget | undefined = {
        type: "settled_before",
        before: { settledAt: DateTime.formatIso(anchorTime), threadId: anchorId },
        anchorThreadId: anchorId,
        includeAnchor: true,
      };
      while (target !== undefined && results.length < 10) {
        const result: OrchestrationV2ArchiveOlderThreadsResult = yield* threads.archiveOlderThreads(
          {
            dryRun: false,
            target,
            limit: 3,
          },
        );
        results.push(result);
        target = result.next;
      }

      // The running thread takes a place in the first call, is counted once, and is never retried.
      expect(results.map((result) => [result.archivedCount, result.anchorArchived])).toEqual([
        [3, true],
        [3, false],
        [1, false],
      ]);
      expect(results.map((result) => result.skipped)).toEqual([
        { running: 1, delegatedTasks: 0, pinned: 0, unavailable: 0 },
        { running: 0, delegatedTasks: 0, pinned: 0, unavailable: 0 },
        { running: 0, delegatedTasks: 0, pinned: 0, unavailable: 0 },
      ]);
      for (const archivedId of [anchorId, ...olderIds.filter((id) => id !== runningId)]) {
        expect(
          (yield* orchestrator.getThreadProjection(archivedId)).thread.archivedAt,
        ).not.toBeNull();
      }
      expect((yield* orchestrator.getThreadProjection(runningId)).thread.archivedAt).toBeNull();
    }).pipe(Effect.provide(layer));
  },
);

it.effect(
  "archiveOlderThreads active_threads skips running, delegated, pinned, settled, and bot threads",
  () => {
    const projectId = ProjectId.make("project:bulk-archive:active");
    const layer = makeLayer();

    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const now = yield* DateTime.now;

      const createActive = (id: string) =>
        orchestrator
          .dispatch({
            type: "thread.create",
            commandId: CommandId.make(`active:create:${id}`),
            threadId: ThreadId.make(id),
            projectId,
            title: id,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
          })
          .pipe(Effect.as(ThreadId.make(id)));

      const anchorId = yield* createActive("active-anchor");
      const eligibleA = yield* createActive("active-eligible-a");
      const eligibleB = yield* createActive("active-eligible-b");
      const pinnedId = yield* createActive("active-pinned");
      const runningId = yield* createActive("active-running");
      const remoteDelegatedId = yield* createActive("active-remote-delegated");
      const settledId = yield* createActive("active-settled");
      const botId = yield* createActive(botThreadId(EnvironmentId.make("env-active")));

      yield* orchestrator.dispatch({
        type: "thread.pin",
        commandId: CommandId.make("active:pin"),
        threadId: pinnedId,
      });
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("active:run"),
        threadId: runningId,
        messageId: MessageId.make("active:msg"),
        text: "Running",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* eventSink.write({
        events: [
          {
            id: EventId.make("evt:remote-delegated"),
            type: "subagent.updated",
            threadId: remoteDelegatedId,
            occurredAt: now,
            payload: {
              id: NodeId.make("subagent:remote"),
              threadId: remoteDelegatedId,
              runId: null,
              parentNodeId: NodeId.make("node:remote"),
              origin: "app_owned",
              createdBy: "agent",
              driver,
              providerInstanceId: codexInstanceId,
              providerThreadId: null,
              childThreadId: null,
              remoteChild: {
                environmentId: EnvironmentId.make("env-remote"),
                threadId: ThreadId.make("remote-child"),
                label: "Remote",
                stopCount: 0,
              },
              nativeTaskRef: null,
              prompt: "Remote work",
              title: "Remote work",
              model: "gpt-5.4",
              status: "running",
              startedAt: now,
              completedAt: null,
              updatedAt: now,
              result: null,
            },
          },
        ],
      });
      yield* orchestrator.dispatch({
        type: "thread.settle",
        commandId: CommandId.make("active:settle"),
        threadId: settledId,
      });

      const candidateIds = [
        eligibleA,
        eligibleB,
        pinnedId,
        runningId,
        remoteDelegatedId,
        settledId,
        botId,
        ThreadId.make("active-missing"),
      ];

      const dryRun = yield* threads.archiveOlderThreads({
        dryRun: true,
        target: {
          type: "active_threads",
          threadIds: candidateIds,
          anchorThreadId: anchorId,
        },
      });
      expect(dryRun).toEqual({
        dryRun: true,
        eligibleCount: 2,
        archivedCount: 0,
        skipped: { running: 1, delegatedTasks: 1, pinned: 1, unavailable: 3 },
        anchorStatus: "eligible",
        anchorArchived: false,
      });

      const executed = yield* threads.archiveOlderThreads({
        dryRun: false,
        target: {
          type: "active_threads",
          threadIds: candidateIds,
          anchorThreadId: anchorId,
          includeAnchor: true,
        },
      });
      expect(executed).toEqual({
        dryRun: false,
        eligibleCount: 3,
        archivedCount: 3,
        skipped: { running: 1, delegatedTasks: 1, pinned: 1, unavailable: 3 },
        anchorStatus: "eligible",
        anchorArchived: true,
      });

      for (const archivedId of [anchorId, eligibleA, eligibleB]) {
        expect(
          (yield* orchestrator.getThreadProjection(archivedId)).thread.archivedAt,
        ).not.toBeNull();
      }
      for (const keptId of [pinnedId, runningId, remoteDelegatedId, settledId, botId]) {
        expect((yield* orchestrator.getThreadProjection(keptId)).thread.archivedAt).toBeNull();
      }
    }).pipe(Effect.provide(layer));
  },
);
