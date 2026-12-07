import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
  type OrchestrationV2DomainEvent,
} from "@t3tools/contracts";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { ClaudeProviderCapabilitiesV2 } from "./Adapters/ClaudeAdapterV2.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import { START_RETRY_MAX_ATTEMPTS, startRetryItemId } from "./StartRetry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

const driver = ProviderDriverKind.make("claudeAgent");
const instanceId = ProviderInstanceId.make("claudeAgent");
const modelSelection = { instanceId, model: "claude-test" };
const senderThreadId = ThreadId.make("thread:start-retry-sender");
const targetThreadId = ThreadId.make("thread:start-retry-target");
const messageId = MessageId.make("message:start-retry-send");
const startError =
  "Claude Code process exited with code 1 before it started.\nFailed to connect to user scope bus via local transport: Connection refused";

/**
 * `start_failed`: the process exits before it reads the turn. `fail_after_start`: the turn
 * began and then failed. `complete`: the turn runs to its end.
 */
type Outcome = "start_failed" | "fail_after_start" | "complete";

const makeAdapter = (cwd: string, outcomes: ReadonlyArray<Outcome>) => {
  const targetStarts: Array<ProviderAdapter.ProviderAdapterV2TurnInput> = [];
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
              const outcome =
                turn.threadId === targetThreadId
                  ? (outcomes[targetStarts.length] ?? "complete")
                  : "running";
              if (turn.threadId === targetThreadId) targetStarts.push(turn);
              const started = yield* DateTime.now;
              const providerTurn = {
                id: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
                providerThreadId: turn.providerThread.id,
                nodeId: turn.rootNodeId,
                runAttemptId: turn.attemptId,
                nativeTurnRef: null,
                ordinal: turn.providerTurnOrdinal,
                status: "running" as const,
                startedAt: started,
                completedAt: null,
              };
              yield* Queue.offer(events, {
                type: "provider_turn.updated",
                driver,
                providerTurn,
              });
              if (outcome === "running") return;
              const failed = outcome !== "complete";
              yield* Queue.offer(events, {
                type: "provider_turn.updated",
                driver,
                providerTurn: {
                  ...providerTurn,
                  status: failed ? "failed" : "completed",
                  completedAt: started,
                },
              });
              yield* Queue.offer(
                events,
                failed
                  ? {
                      type: "turn.terminal",
                      driver,
                      providerThreadId: turn.providerThread.id,
                      providerTurnId: providerTurn.id,
                      runOrdinal: turn.runOrdinal,
                      failureItemOrdinal: turn.providerTurnOrdinal * 100 + 50,
                      status: "failed",
                      failure: makeProviderFailure({
                        class: "transport_error",
                        message: startError,
                      }),
                      threadDisposition: "reusable",
                      ...(outcome === "start_failed" ? { startFailed: true as const } : {}),
                    }
                  : {
                      type: "turn.terminal",
                      driver,
                      providerThreadId: turn.providerThread.id,
                      providerTurnId: providerTurn.id,
                      runOrdinal: turn.runOrdinal,
                      status: "completed",
                      failure: null,
                      threadDisposition: "reusable",
                    },
              );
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
  return { adapter, targetStarts };
};

const createThreads = (cwd: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    for (const [threadId, title] of [
      [senderThreadId, "Sender"],
      [targetThreadId, "Target"],
    ] as const) {
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`create:${threadId}`),
        threadId,
        projectId: ProjectId.make("project:start-retry"),
        title,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
    }
  });

const send = (sender: "agent" | "person") =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("send"),
      threadId: targetThreadId,
      messageId,
      text: "Review the deploy",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      ...(sender === "agent"
        ? { createdBy: "agent", creationSource: "mcp", senderThreadId }
        : { createdBy: "user", creationSource: "web" }),
    });
  });

const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
  Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
    orchestrator.streamDomainEvents.pipe(
      Stream.filter(predicate),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped,
    ),
  );

const isTargetRun = (status: string) => (event: OrchestrationV2DomainEvent) =>
  event.type === "run.updated" &&
  event.payload.threadId === targetThreadId &&
  event.payload.status === status;

// Runs `count` starts of the target's turn. Each start's outcome is written after the drain that
// started it returns, so the clock moves past the retry's wait only once that write is in.
const runStarts = (count: number) =>
  Effect.gen(function* () {
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    for (let start = 0; start < count; start++) {
      const settled = yield* watch(
        (event) =>
          (event.type === "turn-item.updated" &&
            event.payload.threadId === targetThreadId &&
            event.payload.type === "error" &&
            event.payload.status === "running") ||
          isTargetRun("failed")(event) ||
          isTargetRun("completed")(event),
      );
      yield* worker.drain();
      yield* Fiber.join(settled);
      yield* TestClock.adjust("30 seconds");
    }
    yield* worker.drain();
  });

// Drains the worker past every start retry's wait.
const passRetryWaits = Effect.gen(function* () {
  const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
  for (let step = 0; step <= START_RETRY_MAX_ATTEMPTS + 1; step++) {
    yield* worker.drain();
    yield* TestClock.adjust("30 seconds");
  }
  yield* worker.drain();
});

const readTarget = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const target = yield* orchestrator.getThreadProjection(targetThreadId);
  const run = target.runs.find((candidate) => candidate.userMessageId === messageId)!;
  const retryRow = target.turnItems.find((item) => item.id === startRetryItemId(run.id));
  return { target, run, retryRow };
});

const reportsTo = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const thread = yield* orchestrator.getThreadProjection(threadId);
    return thread.messages.filter((message) => message.notification?.outcome === "failed");
  });

it.effect("a turn whose provider fails before starting is retried and then runs once", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("start-retry-recovers");
    const { adapter, targetStarts } = makeAdapter(cwd, ["start_failed", "complete"]);
    yield* Effect.gen(function* () {
      yield* createThreads(cwd);
      yield* send("agent");
      yield* runStarts(2);

      const { target, run, retryRow } = yield* readTarget;
      assert.equal(run.status, "completed");
      assert.equal(targetStarts.length, 2);
      assert.equal(targetStarts[1]!.message.text, targetStarts[0]!.message.text);
      assert.deepInclude(retryRow, { type: "error", status: "completed" });
      assert.deepInclude(retryRow?.type === "error" ? retryRow.retry : undefined, {
        attempt: 1,
        maxAttempts: START_RETRY_MAX_ATTEMPTS,
      });
      assert.lengthOf(
        target.turnItems.filter(
          (item) => item.type === "user_message" && item.messageId === messageId,
        ),
        1,
        "the retried message is not shown twice",
      );
      assert.isFalse(
        target.turnItems.some((item) => item.type === "error" && item.id !== retryRow?.id),
        "an attempt that failed to start leaves no separate error row",
      );
      assert.lengthOf(yield* reportsTo(senderThreadId), 0);
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "start-retry-recovers" },
          ProviderAdapterRegistry.layerSingle(adapter),
          { runEffectWorker: false },
        ),
      ),
    );
  }),
);

it.effect.each(["agent", "person"] as const)(
  "a turn that never starts fails once its retries run out and an agent sender hears it (%s)",
  (sender) =>
    Effect.gen(function* () {
      const name = `start-retry-exhausted-${sender}`;
      const cwd = yield* checkpointWorkspace(name);
      const { adapter, targetStarts } = makeAdapter(
        cwd,
        Array.from({ length: START_RETRY_MAX_ATTEMPTS + 1 }, () => "start_failed" as const),
      );
      yield* Effect.gen(function* () {
        yield* createThreads(cwd);
        yield* send(sender);
        yield* runStarts(START_RETRY_MAX_ATTEMPTS + 1);

        const { run, retryRow } = yield* readTarget;
        assert.equal(run.status, "failed");
        assert.equal(targetStarts.length, START_RETRY_MAX_ATTEMPTS + 1);
        assert.deepInclude(retryRow, { type: "error", status: "failed" });
        assert.equal(retryRow?.type === "error" ? retryRow.retry?.attempt : undefined, 4);
        const reports = yield* reportsTo(senderThreadId);
        if (sender === "person") {
          assert.lengthOf(reports, 0);
          return;
        }
        assert.lengthOf(reports, 1);
        assert.include(reports[0]!.text, "did not run");
        assert.include(
          reports[0]!.text,
          "Claude Code process exited with code 1 before it started.",
        );
        assert.notInclude(reports[0]!.text, "user scope bus");
        assert.include(reports[0]!.text, targetThreadId);
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            { name },
            ProviderAdapterRegistry.layerSingle(adapter),
            { runEffectWorker: false },
          ),
        ),
      );
    }),
);

it.effect("a turn that failed after it started is not retried", () =>
  Effect.gen(function* () {
    const cwd = yield* checkpointWorkspace("start-retry-after-start");
    const { adapter, targetStarts } = makeAdapter(cwd, ["fail_after_start", "complete"]);
    yield* Effect.gen(function* () {
      yield* createThreads(cwd);
      yield* send("agent");
      yield* runStarts(1);

      const { run, retryRow } = yield* readTarget;
      assert.equal(run.status, "failed");
      assert.equal(targetStarts.length, 1);
      assert.isUndefined(retryRow);
      assert.lengthOf(yield* reportsTo(senderThreadId), 0);
    }).pipe(
      Effect.provide(
        ProviderReplayHarness.layerWithRegistry(
          { name: "start-retry-after-start" },
          ProviderAdapterRegistry.layerSingle(adapter),
          { runEffectWorker: false },
        ),
      ),
    );
  }),
);

it.effect.each([true, false])(
  "a restart during a start retry's wait starts the turn at most once (continue after restart: %s)",
  (continueThreadsAfterServerUpdate) =>
    Effect.gen(function* () {
      const name = `start-retry-restart-${continueThreadsAfterServerUpdate}`;
      const cwd = yield* checkpointWorkspace(name);
      const { adapter, targetStarts } = makeAdapter(cwd, ["start_failed", "complete"]);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-start-retry-" });
      const databaseLayer = SqlitePersistence.layerFromPath(
        path.join(directory, "state.sqlite"),
      ).pipe(Layer.provide(NodeServices.layer));
      yield* Effect.provide(Effect.void, databaseLayer);
      const registry = ProviderAdapterRegistry.layerSingle(adapter);

      // The first server sees the start fail and schedules the retry, then stops.
      yield* Effect.gen(function* () {
        yield* createThreads(cwd);
        const retrying = yield* watch(
          (event) =>
            event.type === "turn-item.updated" &&
            event.payload.threadId === targetThreadId &&
            event.payload.type === "error" &&
            event.payload.status === "running",
        );
        yield* send("agent");
        yield* (yield* EffectWorker.OrchestrationEffectWorkerV2).drain();
        yield* Fiber.join(retrying);
        assert.equal(targetStarts.length, 1);
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry({ name }, registry, {
            databaseLayer,
            runEffectWorker: false,
          }),
        ),
      );

      // The next server recovers; the retry's own start must not run beside a resend.
      yield* Effect.gen(function* () {
        yield* passRetryWaits;
        yield* TestClock.adjust("2 minutes");
        yield* passRetryWaits;
        const { run, retryRow } = yield* readTarget;
        assert.isAtMost(targetStarts.length, 2);
        if (continueThreadsAfterServerUpdate) {
          assert.equal(targetStarts.length, 2);
          assert.equal(run.status, "completed");
          assert.lengthOf(yield* reportsTo(senderThreadId), 0);
        } else {
          assert.equal(targetStarts.length, 1);
          assert.equal(run.status, "cancelled");
          assert.deepInclude(retryRow, { type: "error", status: "cancelled" });
          assert.lengthOf(yield* reportsTo(senderThreadId), 1);
        }
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry({ name }, registry, {
            databaseLayer,
            recoverOnStartup: true,
            continueThreadsAfterServerUpdate,
          }),
        ),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
);
