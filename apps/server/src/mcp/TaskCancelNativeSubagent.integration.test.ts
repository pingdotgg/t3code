import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderTurnId,
  type RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import { ClaudeProviderCapabilities } from "../orchestration-v2/Adapters/ClaudeAdapter.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import type { McpInvocationScope } from "./McpInvocationContext.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";

const driver = ProviderDriverKind.make("claudeAgent");
const instanceId = ProviderInstanceId.make("claudeAgent");
const modelSelection = { instanceId, model: "claude-test" };
const provider: ServerProvider = {
  instanceId,
  driver,
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-06-17T00:00:00.000Z",
  models: [
    {
      slug: modelSelection.model,
      name: modelSelection.model,
      isCustom: false,
      capabilities: null,
    },
  ],
  slashCommands: [],
  skills: [],
};

// Cancellation races with turn completion and checkpoint capture; "recorded" restarts before the Stop outbox runs.
const cancelBackgroundOnlyTask = (
  background: "subagent" | "command",
  {
    cancelAt = "settled",
    remote = false,
  }: {
    readonly remote?: boolean;
    readonly cancelAt?: "settled" | "checkpoint" | "recorded" | "delegate";
  } = {},
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace(`task-cancel-background-${background}`);
      const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
      const interrupted: Array<ReadonlyArray<string> | undefined> = [];
      const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
        instanceId,
        driver,
        model: modelSelection.model,
        cwd,
        capabilities: ClaudeProviderCapabilities,
        turns,
        onInterrupt: ({ providerThread }) =>
          Effect.sync(() => {
            interrupted.push(providerThread.pendingBackgroundTasks?.map((t) => t.taskId));
          }),
      });
      const layerAdapters = ProviderAdapterRegistry.layerSingle(adapter);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-task-cancel-" });
      const databaseLayer = SqlitePersistence.layerFromPath(
        path.join(directory, "state.sqlite"),
      ).pipe(Layer.provide(NodeServices.layer));
      // Migrate the file first, as an existing install's database already is.
      yield* Effect.provide(Effect.void, databaseLayer);
      // Each build is a server on the same database; the second runs startup recovery.
      const makeLayerTest = (restarted: boolean) =>
        OrchestratorMcpService.layer.pipe(
          Layer.provideMerge(
            McpToolkitSupport.makeMcpTestBaseLayer({
              prefix: "t3-task-cancel-native-",
              name: "task-cancel-native-subagent",
              databaseLayer,
              adapterRegistry: layerAdapters,
              providerRegistry: ProviderRegistryMock.layer([provider]),
              recoverOnStartup: restarted,
              environmentDescriptor: descriptorOf(
                EnvironmentId.make("environment:task-cancel"),
                "Task Cancel",
              ),
            }),
          ),
          Layer.fresh,
        );

      const stopped = yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const eventSink = yield* EventSink.EventSinkV2;
        const parentThreadId = ThreadId.make("thread:task-cancel-parent");
        // Read the cursor before forking: provider events offered right after a watch can
        // commit before a live-tail subscriber has read its starting sequence.
        const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
          eventSink.latestSequence().pipe(
            Effect.flatMap((afterSequence) =>
              eventSink.stream({ afterSequence }).pipe(
                Stream.map((stored) => stored.event),
                Stream.filter(predicate),
                Stream.take(1),
                Stream.runDrain,
                Effect.forkScoped,
              ),
            ),
          );
        const turnRunning = () =>
          watch(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          );
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-parent"),
          threadId: parentThreadId,
          projectId: ProjectId.make("project:task-cancel"),
          title: "Parent",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: cwd,
          createdBy: "user",
          creationSource: "web",
        });
        const parentRunning = yield* turnRunning();
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("start-parent"),
          threadId: parentThreadId,
          messageId: MessageId.make("message:start-parent"),
          text: "Delegate a review",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        yield* Fiber.join(parentRunning);

        const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
        const childRunning = yield* turnRunning();
        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make("delegate"),
          parentThreadId,
          parentRunId: parentRun.id,
          parentNodeId: parentRun.rootNodeId!,
          task: "Review the change",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          completionWake: "always",
          createdBy: "agent",
          creationSource: "mcp",
        });
        yield* worker.drain();
        yield* Fiber.join(childRunning);
        const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
        const child = turns.find((entry) => entry.turn.threadId === task.childThreadId)!;
        const childTurn = (yield* orchestrator.getThreadProjection(task.childThreadId!))
          .providerTurns[0]!;

        const now = yield* DateTime.now;
        const subagentId = NodeId.make("node:native-subagent");
        const native = {
          threadId: task.childThreadId!,
          runId: child.turn.runId,
          origin: "provider_native",
          driver,
          providerInstanceId: instanceId,
          providerThreadId: childTurn.providerThreadId,
          childThreadId: null,
          prompt: "Check the tests",
          title: null,
          status: "running",
          result: null,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
        } as const;
        const waiting = yield* watch(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === child.turn.runId &&
            event.payload.status === "completed",
        );
        const nativeSubagentEvents = [
          {
            type: "node.updated",
            driver,
            node: {
              id: subagentId,
              threadId: native.threadId,
              runId: native.runId,
              parentNodeId: child.turn.rootNodeId,
              rootNodeId: child.turn.rootNodeId,
              kind: "subagent",
              status: "running",
              countsForRun: false,
              providerThreadId: childTurn.providerThreadId,
              providerTurnId: childTurn.id,
              nativeItemRef: null,
              runtimeRequestId: null,
              checkpointScopeId: null,
              startedAt: now,
              completedAt: null,
            },
          },
          {
            type: "subagent.updated",
            driver,
            subagent: {
              ...native,
              id: subagentId,
              parentNodeId: child.turn.rootNodeId,
              createdBy: "agent",
              nativeTaskRef: null,
              model: null,
            },
          },
          {
            type: "turn_item.updated",
            driver,
            turnItem: {
              ...native,
              id: TurnItemId.make("turn-item:native-subagent"),
              nodeId: subagentId,
              providerTurnId: childTurn.id,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              type: "subagent",
              subagentId,
            },
          },
        ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>;
        const shellEvents = [
          {
            type: "provider_thread.updated",
            driver,
            providerThread: {
              ...child.turn.providerThread,
              status: "active",
              pendingBackgroundTasks: [
                { taskId: "bg-sleep", description: "sleep 300", kind: "command", awaited: true },
              ],
              updatedAt: now,
            },
          },
        ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>;
        const started = yield* watch((event) =>
          background === "subagent"
            ? event.type === "subagent.updated" && event.payload.id === subagentId
            : event.type === "provider-thread.updated" &&
              event.threadId === task.childThreadId &&
              (event.payload.pendingBackgroundTasks?.length ?? 0) > 0,
        );
        // An async question the child asked during its turn, and one no run of this task owns.
        const question = (id: string, nodeId: NodeId) =>
          ({
            type: "runtime_request.updated",
            driver,
            runtimeRequest: {
              id: RuntimeRequestId.make(id),
              nodeId,
              providerTurnId: childTurn.id,
              nativeRequestRef: null,
              kind: "user_input",
              status: "pending",
              responseCapability: { type: "message" },
              createdAt: now,
              resolvedAt: null,
            },
          }) satisfies ProviderAdapter.ProviderAdapterEvent;
        for (const event of [
          question("request:owned", child.turn.rootNodeId),
          question("request:unrelated", NodeId.make("node:unrelated")),
          ...(background === "subagent" ? nativeSubagentEvents : shellEvents),
        ]) {
          yield* Queue.offer(child.events, event);
        }
        yield* Fiber.join(started);
        if (remote) {
          yield* orchestrator.dispatch({
            type: "delegated_task.remote.request",
            commandId: CommandId.make("remote-descendant"),
            parentThreadId: task.childThreadId!,
            parentRunId: child.turn.runId,
            parentNodeId: child.turn.rootNodeId,
            task: "Work in a linked environment",
            driver,
            modelSelection,
            remoteChild: {
              environmentId: EnvironmentId.make("environment:remote-descendant"),
              threadId: ThreadId.make("thread:remote-descendant"),
              label: "Remote",
            },
          });
        }
        for (const event of [
          {
            type: "provider_turn.updated",
            driver,
            providerTurn: { ...childTurn, status: "completed", completedAt: now },
          },
          {
            type: "turn.terminal",
            driver,
            providerThreadId: childTurn.providerThreadId,
            providerTurnId: childTurn.id,
            runOrdinal: child.turn.runOrdinal,
            status: "completed",
            failure: null,
            threadDisposition: "reusable",
          },
        ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>) {
          yield* Queue.offer(child.events, event);
        }
        yield* Fiber.join(waiting);
        if (cancelAt !== "checkpoint" && cancelAt !== "recorded") yield* worker.drain();

        const scope: McpInvocationScope = {
          environmentId: EnvironmentId.make("environment:task-cancel"),
          requestNamespace: "provider-session:task-cancel",
          thread: {
            threadId: parentThreadId,
            providerSessionId: "provider-session:task-cancel",
            providerInstanceId: instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        if (cancelAt === "delegate") {
          // The child's run settled while its native subagent still runs, and that subagent delegates.
          const childScope: McpInvocationScope = {
            ...scope,
            thread: { ...scope.thread!, threadId: task.childThreadId! },
          };
          const delegated = yield* service.delegateTask(childScope, { task: "Reply OK." });
          assert.equal(delegated.status, "starting");
          return undefined;
        }
        const before = yield* service.taskStatus(scope, task.id);
        assert.equal(before.status, "running");
        // The child's run completes when its turn ends, before its checkpoint capture runs.
        assert.equal(before.workState, "waiting_for_children");

        const parentTask = Effect.map(orchestrator.getThreadProjection(parentThreadId), (parent) =>
          parent.subagents.find((entry) => entry.id === task.id),
        );
        if (cancelAt === "recorded") {
          const commandId = CommandId.make("stop-recorded");
          yield* orchestrator.cancelDelegatedTask({
            parentThreadId,
            taskId: task.id,
            command: {
              type: "thread.stop",
              commandId,
              threadId: task.childThreadId!,
              stopDelegatedTasks: false,
            },
            stopDescendants: () => Effect.void,
          });
          const committed = yield* eventSink.readByCommandId({ commandId }).pipe(Stream.runCollect);
          assert.isTrue(
            committed.some(
              ({ event }) =>
                event.type === "subagent.updated" && event.payload.cancelledRunId !== undefined,
            ),
          );
          assert.isTrue(
            committed.some(
              ({ event }) =>
                event.type === "turn-item.updated" &&
                event.payload.type === "run_interrupt_request",
            ),
          );
          // The child's turn already ended, so the cancel settles its finished run in this commit.
          assert.equal((yield* parentTask)?.status, "interrupted");
          return { scope, taskId: task.id, settled: undefined };
        }
        // Settling the task ends the async question it left, after its own row.
        const settled = yield* watch(
          (event) =>
            event.type === "runtime-request.updated" &&
            event.payload.id === "request:owned" &&
            event.payload.status === "resolved",
        );
        const cancelled = yield* service.cancelTask(scope, {
          taskId: task.id,
          clientRequestId: "cancel-task",
        });
        assert.equal(cancelled.status, "cancel_requested");
        assert.equal((yield* parentTask)?.cancelledRunId, child.turn.runId);
        yield* worker.drain();
        const owned = Effect.map(orchestrator.getThreadProjection(task.childThreadId!), (child) =>
          child.runtimeRequests.find((request) => request.id === "request:owned"),
        );
        // task_cancel settles a finished turn itself; a running one settles when it ends.
        if ((yield* owned)?.status !== "resolved") yield* Fiber.join(settled);

        const childAfter = yield* orchestrator.getThreadProjection(task.childThreadId!);
        const nativeStatus = background === "subagent" ? "interrupted" : undefined;
        assert.equal(
          childAfter.subagents.find((entry) => entry.id === subagentId)?.status,
          nativeStatus,
        );
        assert.equal(
          childAfter.nodes.find((entry) => entry.id === subagentId)?.status,
          nativeStatus,
        );
        assert.equal(
          childAfter.turnItems.find(
            (item) => item.type === "subagent" && item.subagentId === subagentId,
          )?.status,
          nativeStatus,
        );
        if (remote) {
          const descendant = childAfter.subagents.find((entry) => entry.remoteChild !== undefined);
          assert.equal(descendant?.status, "interrupted");
          assert.notEqual(descendant?.remoteChild?.stoppedThere, true);
        }
        // Stop reached the provider turn that owns the shell.
        if (background === "command") assert.deepEqual(interrupted, [["bg-sleep"]]);
        assert.equal(childAfter.runs.length, 1);
        // A Stop accepted before the run's checkpoint settled it ends that run as interrupted.
        assert.equal(
          childAfter.runs.find((run) => run.id === child.turn.runId)?.status,
          cancelAt === "checkpoint" ? "interrupted" : "completed",
        );
        assert.deepEqual(
          childAfter.runtimeRequests.map((request) => [request.id, request.status]),
          [
            ["request:owned", "resolved"],
            ["request:unrelated", "pending"],
          ],
        );

        const after = yield* service.taskStatus(scope, task.id);
        assert.equal(after.status, "interrupted");
        assert.equal(after.workState, "result_available");
        const settledTask = yield* parentTask;
        assert.equal(settledTask?.status, "interrupted");
        assert.notEqual(settledTask?.completedAt, null);
        assert.equal(settledTask?.cancelledRunId, child.turn.runId);

        return { scope, taskId: task.id, settled: settledTask };
      }).pipe(Effect.provide(makeLayerTest(false)));
      if (stopped === undefined) return;

      // A server restarted on the same database runs startup recovery and keeps the outcome.
      yield* Effect.gen(function* () {
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
        yield* orchestrator.recoverDelegatedTasks;
        const task = (yield* orchestrator.getThreadProjection(
          stopped.scope.thread!.threadId,
        )).subagents.find((entry) => entry.id === stopped.taskId);
        const status = yield* service.taskStatus(stopped.scope, stopped.taskId);
        assert.equal(status.status, "interrupted");
        assert.equal(status.summary, task?.result);
        assert.equal(task?.status, "interrupted");
        assert.notEqual(task?.completedAt, null);
        if (stopped.settled !== undefined) assert.deepEqual(task, stopped.settled);
      }).pipe(Effect.provide(makeLayerTest(true)));
    }),
  ).pipe(Effect.provide(NodeServices.layer));

it.effect("task_cancel ends a delegated child's background native subagent", () =>
  cancelBackgroundOnlyTask("subagent"),
);

it.effect("task_cancel ends a delegated child's background shell command", () =>
  cancelBackgroundOnlyTask("command"),
);

it.effect("task_cancel ends background work while the child's run captures its checkpoint", () =>
  cancelBackgroundOnlyTask("command", { cancelAt: "checkpoint" }),
);

it.effect("cancellation and Stop commit together and recover before the outbox ran", () =>
  cancelBackgroundOnlyTask("subagent", { cancelAt: "recorded" }),
);

it.effect("task_cancel stops a remote descendant without reacquiring its parent lock", () =>
  cancelBackgroundOnlyTask("command", { remote: true }),
);

it.effect("a native background subagent delegates after its parent's run completes", () =>
  cancelBackgroundOnlyTask("subagent", { cancelAt: "delegate" }),
);

const settle = Effect.gen(function* () {
  const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
  for (let attempt = 0; attempt < 5; attempt++) {
    yield* worker.drain();
    yield* TestClock.adjust("1 second");
  }
});

// A provider whose turns run until the test ends them, or until they are interrupted.
const fanOutHarness = (name: string) =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace(name);
    const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
    const ended = new Set<string>();
    const terminal = (entry: (typeof turns)[number], status: "completed" | "interrupted") =>
      Effect.gen(function* () {
        if (ended.has(entry.turn.attemptId)) return;
        ended.add(entry.turn.attemptId);
        const now = yield* DateTime.now;
        const providerTurnId = ProviderTurnId.make(`provider-turn:${entry.turn.attemptId}`);
        yield* Queue.offer(entry.events, {
          type: "provider_turn.updated",
          driver,
          providerTurn: {
            id: providerTurnId,
            providerThreadId: entry.turn.providerThread.id,
            nodeId: entry.turn.rootNodeId,
            runAttemptId: entry.turn.attemptId,
            nativeTurnRef: null,
            ordinal: entry.turn.providerTurnOrdinal,
            status,
            startedAt: now,
            completedAt: now,
          },
        });
        yield* Queue.offer(entry.events, {
          type: "turn.terminal",
          driver,
          providerThreadId: entry.turn.providerThread.id,
          providerTurnId,
          runOrdinal: entry.turn.runOrdinal,
          status,
          failure: null,
          threadDisposition: "reusable",
        });
      });
    const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
      instanceId,
      driver,
      model: modelSelection.model,
      cwd,
      capabilities: ClaudeProviderCapabilities,
      turns,
      onInterrupt: ({ providerTurnId }) => {
        const entry = turns.find(
          ({ turn }) => ProviderTurnId.make(`provider-turn:${turn.attemptId}`) === providerTurnId,
        );
        return entry === undefined ? Effect.void : terminal(entry, "interrupted");
      },
    });
    const layer = McpToolkitSupport.makeMcpTestBaseLayer({
      name,
      adapterRegistry: ProviderAdapterRegistry.layerSingle(adapter),
      providerRegistry: ProviderRegistryMock.layer([provider]),
    });
    return { cwd, turns, terminal, layer };
  });

const startParent = (input: { readonly threadId: ThreadId; readonly cwd: string }) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const parentRunning = yield* orchestrator.streamDomainEvents.pipe(
      Stream.filter(
        (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
      ),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped,
    );
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${input.threadId}`),
      threadId: input.threadId,
      projectId: ProjectId.make(`project:${input.threadId}`),
      title: "Parent",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: input.cwd,
      createdBy: "user",
      creationSource: "web",
    });
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`start:${input.threadId}`),
      threadId: input.threadId,
      messageId: MessageId.make(`message:start:${input.threadId}`),
      text: "Delegate the work",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    yield* worker.drain();
    yield* Fiber.join(parentRunning);
    return (yield* orchestrator.getThreadProjection(input.threadId)).runs[0]!;
  });

const delegate = (input: {
  readonly parentThreadId: ThreadId;
  readonly parentRun: { readonly id: RunId; readonly rootNodeId: NodeId | null };
  readonly key: string;
}) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.dispatch({
      type: "delegated_task.request",
      commandId: CommandId.make(`delegate:${input.key}`),
      parentThreadId: input.parentThreadId,
      parentRunId: input.parentRun.id,
      parentNodeId: input.parentRun.rootNodeId!,
      task: `Task ${input.key}`,
      title: `Task ${input.key}`,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      completionWake: "always",
      createdBy: "agent",
      creationSource: "mcp",
    }),
  );

it.effect("concurrent delegations and a user message to one parent each land once, in order", () =>
  Effect.gen(function* () {
    const harness = yield* fanOutHarness("delegated-concurrent-fan-out");
    const parentThreadId = ThreadId.make("thread:delegated-concurrent-parent");
    return yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parentRun = yield* startParent({ threadId: parentThreadId, cwd: harness.cwd });
      const keys = ["a", "b", "c", "d", "e", "f"];
      // The user writes to the parent while its agent is still delegating.
      const userMessage = orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("user-mid-fan-out"),
        threadId: parentThreadId,
        messageId: MessageId.make("message:user-mid-fan-out"),
        text: "Are you there?",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* Effect.all(
        [
          ...keys.slice(0, 3).map((key) => delegate({ parentThreadId, parentRun, key })),
          userMessage,
          ...keys.slice(3).map((key) => delegate({ parentThreadId, parentRun, key })),
        ],
        { concurrency: "unbounded" },
      );

      const parent = yield* orchestrator.getThreadProjection(parentThreadId);
      const tasks = parent.subagents.filter((task) => task.origin === "app_owned");
      assert.deepEqual(
        tasks.map((task) => task.title).toSorted(),
        keys.map((key) => `Task ${key}`),
      );
      assert.equal(new Set(tasks.map((task) => task.childThreadId)).size, keys.length);
      const ordinals = parent.turnItems
        .filter((item) => item.type === "subagent")
        .map((item) => item.ordinal);
      assert.equal(new Set(ordinals).size, keys.length, "each task has its own turn item ordinal");
      for (const task of tasks) {
        const child = yield* orchestrator.getThreadProjection(task.childThreadId!);
        assert.equal(child.runs.length, 1, `${task.title} started one child run`);
      }
      const message = parent.messages.find((each) => each.id === "message:user-mid-fan-out");
      assert.isDefined(message, "the user's message was accepted mid fan-out");
      assert.equal(
        parent.runs.find((run) => run.id === message?.runId)?.status,
        "queued",
        "it waits for the delegating turn, as any message to a busy thread does",
      );
    }).pipe(Effect.provide(harness.layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a cancel racing a child's completion settles the task once", () =>
  Effect.gen(function* () {
    const harness = yield* fanOutHarness("delegated-cancel-race");
    const parentThreadId = ThreadId.make("thread:delegated-cancel-race-parent");
    return yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parentRun = yield* startParent({ threadId: parentThreadId, cwd: harness.cwd });
      yield* delegate({ parentThreadId, parentRun, key: "race" });
      yield* settle;
      const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
      const childThreadId = task.childThreadId!;
      const child = harness.turns.find((entry) => entry.turn.threadId === childThreadId)!;

      yield* Effect.all(
        [
          harness.terminal(child, "completed"),
          orchestrator.cancelDelegatedTask({
            parentThreadId,
            taskId: task.id,
            command: {
              type: "thread.stop",
              commandId: CommandId.make("cancel-race-stop"),
              threadId: childThreadId,
              stopDelegatedTasks: false,
            },
            stopDescendants: () => Effect.void,
          }),
        ],
        { concurrency: "unbounded" },
      );
      yield* settle;

      const settled = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.find(
        (row) => row.id === task.id,
      );
      assert.include(["completed", "interrupted"], settled?.status);
      assert.notEqual(settled?.completedAt, null);
      const childAfter = yield* orchestrator.getThreadProjection(childThreadId);
      assert.deepEqual(
        childAfter.runs.map((run) => run.status).filter((status) => status === "running"),
        [],
      );
      const results = childAfter.contextTransfers.filter(
        (transfer) =>
          transfer.type === "subagent_result" && transfer.targetThreadId === parentThreadId,
      );
      assert.equal(results.length, 1, "one result reached the parent");

      // A late repeat of the child's terminal update finds the task settled and changes nothing.
      const before = yield* orchestrator.getThreadProjection(parentThreadId);
      const run = childAfter.runs[0]!;
      yield* (yield* EventSink.EventSinkV2).write({
        commandId: CommandId.make("command:test:repeat-terminal"),
        events: [
          {
            id: EventId.make("event:repeat-terminal"),
            type: "run.updated",
            threadId: childThreadId,
            runId: run.id,
            occurredAt: yield* DateTime.now,
            payload: run,
          },
        ],
      });
      yield* settle;
      const after = yield* orchestrator.getThreadProjection(parentThreadId);
      assert.deepEqual(after.subagents, before.subagents);
      assert.deepEqual(after.messages, before.messages);
    }).pipe(Effect.provide(harness.layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("one bulk cancel stops running and not yet started children, starting none", () =>
  Effect.gen(function* () {
    const harness = yield* fanOutHarness("delegated-bulk-cancel");
    const parentThreadId = ThreadId.make("thread:delegated-bulk-cancel-parent");
    return yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parentRun = yield* startParent({ threadId: parentThreadId, cwd: harness.cwd });
      yield* delegate({ parentThreadId, parentRun, key: "running" });
      yield* settle;
      // The effect worker has not run since, so these children have not reached their provider.
      yield* delegate({ parentThreadId, parentRun, key: "waiting-1" });
      yield* delegate({ parentThreadId, parentRun, key: "waiting-2" });
      const tasks = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents;
      assert.lengthOf(tasks, 3);
      const startedBefore = new Set(harness.turns.map((entry) => entry.turn.threadId));
      assert.deepEqual(
        tasks.map((task) => startedBefore.has(task.childThreadId!)),
        [true, false, false],
      );

      const results = yield* orchestrator.cancelDelegatedTasks({
        parentThreadId,
        tasks: tasks.map((task) => ({
          taskId: task.id,
          command: {
            type: "thread.stop" as const,
            commandId: CommandId.make(`bulk-cancel:${task.id}`),
            threadId: task.childThreadId!,
            stopDelegatedTasks: false,
          },
          stopDescendants: () => Effect.void,
          disposeCompletionDelivery: true,
        })),
      });
      assert.deepEqual(
        results.map(({ stop }) => stop._tag),
        ["Success", "Success", "Success"],
      );
      yield* settle;

      const startedAfter = new Set(harness.turns.map((entry) => entry.turn.threadId));
      const parent = yield* orchestrator.getThreadProjection(parentThreadId);
      for (const task of tasks) {
        const settled = parent.subagents.find((row) => row.id === task.id)!;
        assert.include(["interrupted", "cancelled"], settled.status, `${task.title} settled`);
        assert.notEqual(settled.completedAt, null);
        assert.equal(settled.completionDelivery?.state, "disposed", `${task.title} wakes no one`);
        const child = yield* orchestrator.getThreadProjection(task.childThreadId!);
        assert.deepEqual(
          child.runs.filter((run) => run.status !== "interrupted" && run.status !== "cancelled"),
          [],
        );
        if (!startedBefore.has(task.childThreadId!)) {
          assert.isFalse(startedAfter.has(task.childThreadId!), `${task.title} never started`);
        }
      }
      assert.isFalse(
        parent.messages.some((message) => message.delegatedCompletion !== undefined),
        "no wake for the cancelling parent",
      );
    }).pipe(Effect.provide(harness.layer));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
