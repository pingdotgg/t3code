import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ThreadId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { ClaudeProviderCapabilitiesV2 } from "./Adapters/ClaudeAdapterV2.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const driver = ProviderDriverKind.make("claudeAgent");
const instanceId = ProviderInstanceId.make("claudeAgent");
const modelSelection = { instanceId, model: "claude-test" };
const parentThreadId = ThreadId.make("thread:delegated-terminal-retry-parent");
const stopRaceParentId = ThreadId.make("thread:delegated-stop-race-parent");
const childError = "Failed to initialize session: No space left on device";

type ParentRead = {
  readonly store: ProjectionStore.ProjectionStoreV2["Service"];
  readonly threadId: ThreadId;
  readonly fields: ReadonlyArray<string>;
  readonly filter: Parameters<ProjectionStore.ProjectionStoreV2["Service"]["getThreadRecords"]>[2];
};

// The parent hears of a child only from the reaction to the child's terminal run.
// The injected failure stands in for a storage error, such as a full disk, and fails once.
const runDelegation = (input: {
  readonly name: string;
  readonly parentEndsFirst: boolean;
  readonly failRead?: (read: ParentRead) => Effect.Effect<boolean>;
  readonly failChildRunMessage?: boolean;
}) =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace(input.name);
    let armed = false;
    const turns: Array<{
      readonly turn: ProviderAdapter.ProviderAdapterV2TurnInput;
      readonly events: Queue.Queue<ProviderAdapter.ProviderAdapterV2Event>;
    }> = [];
    const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
      instanceId,
      driver,
      getCapabilities: () => Effect.succeed(ClaudeProviderCapabilitiesV2),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: (session) =>
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
          return {
            instanceId,
            driver,
            providerSessionId: session.providerSessionId,
            providerSession: {
              id: session.providerSessionId,
              driver,
              providerInstanceId: instanceId,
              status: "ready",
              cwd,
              model: modelSelection.model,
              capabilities: ClaudeProviderCapabilitiesV2,
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
            events: Stream.fromQueue(events),
            ensureThread: ({ threadId }) =>
              IdAllocator.isDelegatedTaskThread(threadId)
                ? Effect.fail(
                    new ProviderAdapter.ProviderAdapterEnsureThreadError({
                      driver,
                      threadId,
                      cause: new Error(childError),
                    }),
                  )
                : Effect.succeed({
                    id: ProviderThreadId.make(`provider-thread:${threadId}`),
                    driver,
                    providerInstanceId: instanceId,
                    providerSessionId: session.providerSessionId,
                    appThreadId: threadId,
                    ownerNodeId: null,
                    nativeThreadRef: { driver, nativeId: `native:${threadId}`, strength: "strong" },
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
                turns.push({ turn, events });
                yield* Queue.offer(events, {
                  type: "provider_turn.updated",
                  driver,
                  providerTurn: {
                    id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                    providerThreadId: turn.providerThread.id,
                    nodeId: turn.rootNodeId,
                    runAttemptId: turn.attemptId,
                    nativeTurnRef: null,
                    ordinal: turn.providerTurnOrdinal,
                    status: "running",
                    startedAt: now,
                    completedAt: null,
                  },
                });
              }),
            steerTurn: () => Effect.die("unused"),
            interruptTurn: () => Effect.void,
            respondToRuntimeRequest: () => Effect.die("unused"),
            readThreadSnapshot: () => Effect.die("unused"),
            rollbackThread: () => Effect.die("unused"),
            forkThread: () => Effect.die("unused"),
          };
        }),
    };
    const layerTest = ProviderReplayHarness.layerWithRegistry(
      { name: input.name },
      ProviderAdapterRegistry.layerSingle(adapter),
      {
        runEffectWorker: false,
        wrapProjectionStore: (store) => ({
          ...store,
          getThreadRecords: (threadId, fields, filter) =>
            Effect.gen(function* () {
              if (
                armed &&
                input.failRead !== undefined &&
                (yield* input.failRead({ store, threadId, fields, filter }))
              ) {
                armed = false;
                return yield* new ProjectionStore.ProjectionStoreReadError({ threadId });
              }
              return yield* store.getThreadRecords(threadId, fields, filter);
            }),
          getRunMessage: (threadId, runId) => {
            if (
              !armed ||
              !input.failChildRunMessage ||
              !IdAllocator.isDelegatedTaskThread(threadId)
            ) {
              return store.getRunMessage(threadId, runId);
            }
            armed = false;
            return Effect.fail(new ProjectionStore.ProjectionStoreReadError({ threadId }));
          },
        }),
      },
    );

    return yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
        orchestrator.streamDomainEvents.pipe(
          Stream.filter(predicate),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-parent"),
        threadId: parentThreadId,
        projectId: ProjectId.make("project:delegated-terminal-retry"),
        title: "Parent",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
      const parentRunning = yield* watch(
        (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
      );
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
      const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
      const childThreadId = task.childThreadId!;

      const endParentTurn = Effect.gen(function* () {
        const parentTurn = (yield* orchestrator.getThreadProjection(parentThreadId))
          .providerTurns[0]!;
        const parentEvents = turns.find((entry) => entry.turn.threadId === parentThreadId)!.events;
        const now = yield* DateTime.now;
        yield* Queue.offer(parentEvents, {
          type: "provider_turn.updated",
          driver,
          providerTurn: { ...parentTurn, status: "completed", completedAt: now },
        });
        yield* Queue.offer(parentEvents, {
          type: "turn.terminal",
          driver,
          providerThreadId: parentTurn.providerThreadId,
          providerTurnId: parentTurn.id,
          runOrdinal: parentRun.ordinal,
          status: "completed",
          failure: null,
          threadDisposition: "reusable",
        });
      });

      if (input.parentEndsFirst) {
        const parentEnded = yield* watch(
          (event) =>
            event.type === "run.updated" &&
            event.payload.id === parentRun.id &&
            event.payload.status !== "running",
        );
        yield* endParentTurn;
        yield* Fiber.join(parentEnded);
      }

      armed = true;
      const childFailed = yield* watch(
        (event) =>
          event.type === "run.updated" &&
          event.payload.threadId === childThreadId &&
          event.payload.status === "failed",
      );
      for (let attempt = 0; attempt < 5; attempt++) {
        yield* worker.drain();
        yield* TestClock.adjust("1 second");
      }
      yield* Fiber.join(childFailed);

      if (!input.parentEndsFirst) yield* endParentTurn;
      for (let attempt = 0; attempt < 5; attempt++) {
        yield* worker.drain();
        yield* TestClock.adjust("30 seconds");
      }

      assert.isFalse(armed, "the injected read failed once");
      const parent = yield* orchestrator.getThreadProjection(parentThreadId);
      const settled = parent.subagents.find((row) => row.id === task.id);
      assert.equal(settled?.status, "failed");
      assert.equal(settled?.result, childError);
      assert.isTrue(
        parent.messages.some(
          (message) => message.delegatedCompletion?.taskIds.includes(task.id) === true,
        ),
        "the parent is woken with the child's failure",
      );
    }).pipe(Effect.provide(layerTest));
  });

it.effect("a delegated child that fails to start reaches its parent after a failed read", () =>
  runDelegation({
    name: "delegated-child-terminal-retry",
    parentEndsFirst: false,
    // Only finalizing the parent's task reads its rows by child thread.
    failRead: ({ filter }) => Effect.succeed(filter?.subagentChildThreadIds !== undefined),
  }),
);

it.effect("stopping a delegated child with a queued message does not report the task ended", () =>
  Effect.gen(function* () {
    const { cwd, turns, terminal, layer } = yield* fanOutHarness("delegated-stop-race");
    return yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parentRun = yield* startParent({ threadId: stopRaceParentId, cwd });
      yield* delegate({ parentThreadId: stopRaceParentId, parentRun, key: "queued" });
      const task = (yield* orchestrator.getThreadProjection(stopRaceParentId)).subagents[0]!;
      const childThreadId = task.childThreadId!;

      // The parent's own turn ends, so a completion wake would start it again.
      yield* terminal(
        turns.find((entry) => entry.turn.threadId === stopRaceParentId)!,
        "completed",
      );
      yield* settle;
      const childRun = (yield* orchestrator.getThreadProjection(childThreadId)).runs[0]!;
      assert.equal(childRun.status, "running");

      // The user types a message in the child pane, then presses Stop there.
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("child-follow-up"),
        threadId: childThreadId,
        messageId: MessageId.make("message:child-follow-up"),
        text: "Actually, do it this way",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("child-stop"),
        threadId: childThreadId,
        runId: childRun.id,
        holdQueue: true,
      });
      yield* settle;

      const child = yield* orchestrator.getThreadProjection(childThreadId);
      assert.deepEqual(
        child.runs.map((run) => [run.ordinal, run.status, run.queueHeld ?? false]),
        [
          [1, "interrupted", false],
          [2, "queued", true],
        ],
      );
      const parent = yield* orchestrator.getThreadProjection(stopRaceParentId);
      const wakes = parent.messages.filter(
        (message) => message.delegatedCompletion?.taskIds.includes(task.id) === true,
      );
      // The user's message still waits to run in the child's checkout, so the task has not ended.
      assert.deepEqual(
        wakes.map((message) => message.text),
        [],
      );
      assert.notInclude(
        ["completed", "failed", "cancelled", "interrupted"],
        parent.subagents.find((row) => row.id === task.id)?.status,
      );

      // Discarding the held message leaves the stopped run as the task's result.
      yield* orchestrator.dispatch({
        type: "queued-run.cancel",
        commandId: CommandId.make("child-discard"),
        threadId: childThreadId,
        runId: child.runs[1]!.id,
      });
      yield* settle;
      const settled = yield* orchestrator.getThreadProjection(stopRaceParentId);
      assert.equal(settled.subagents.find((row) => row.id === task.id)?.status, "interrupted");
    }).pipe(Effect.provide(layer));
  }),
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
    const turns: Array<{
      readonly turn: ProviderAdapter.ProviderAdapterV2TurnInput;
      readonly events: Queue.Queue<ProviderAdapter.ProviderAdapterV2Event>;
    }> = [];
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
    const adapter: ProviderAdapter.ProviderAdapterV2["Service"] = {
      instanceId,
      driver,
      getCapabilities: () => Effect.succeed(ClaudeProviderCapabilitiesV2),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: (session) =>
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
          return {
            instanceId,
            driver,
            providerSessionId: session.providerSessionId,
            providerSession: {
              id: session.providerSessionId,
              driver,
              providerInstanceId: instanceId,
              status: "ready",
              cwd,
              model: modelSelection.model,
              capabilities: ClaudeProviderCapabilitiesV2,
              createdAt: now,
              updatedAt: now,
              lastError: null,
            },
            events: Stream.fromQueue(events),
            ensureThread: ({ threadId }) =>
              Effect.succeed({
                id: ProviderThreadId.make(`provider-thread:${threadId}`),
                driver,
                providerInstanceId: instanceId,
                providerSessionId: session.providerSessionId,
                appThreadId: threadId,
                ownerNodeId: null,
                nativeThreadRef: { driver, nativeId: `native:${threadId}`, strength: "strong" },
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
                turns.push({ turn, events });
                yield* Queue.offer(events, {
                  type: "provider_turn.updated",
                  driver,
                  providerTurn: {
                    id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                    providerThreadId: turn.providerThread.id,
                    nodeId: turn.rootNodeId,
                    runAttemptId: turn.attemptId,
                    nativeTurnRef: null,
                    ordinal: turn.providerTurnOrdinal,
                    status: "running",
                    startedAt: now,
                    completedAt: null,
                  },
                });
              }),
            steerTurn: () => Effect.die("unused"),
            interruptTurn: ({ providerTurnId }) =>
              Effect.gen(function* () {
                const entry = turns.find(
                  (candidate) =>
                    ProviderTurnId.make(`provider-turn:${candidate.turn.attemptId}`) ===
                    providerTurnId,
                );
                if (entry !== undefined) yield* terminal(entry, "interrupted");
              }),
            respondToRuntimeRequest: () => Effect.die("unused"),
            readThreadSnapshot: () => Effect.die("unused"),
            rollbackThread: () => Effect.die("unused"),
            forkThread: () => Effect.die("unused"),
          };
        }),
    };
    const layer = ProviderReplayHarness.layerWithRegistry(
      { name },
      ProviderAdapterRegistry.layerSingle(adapter),
      { runEffectWorker: false },
    );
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
  }),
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
  }),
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
  }),
);
