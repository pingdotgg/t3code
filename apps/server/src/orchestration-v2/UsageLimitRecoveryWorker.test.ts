import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  MessageId,
  OrchestrationV2Command,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
  type ServerProvider,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ClaudeProviderCapabilities } from "./Adapters/ClaudeAdapter.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";
import {
  makeRun,
  makeThread,
  runEvent,
  threadCreatedEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { limitFallbackCommand, limitRecoveryCommand } from "./usageLimitRecovery.ts";

it.effect("idle sweeps skip SQL until the next wake time or a relevant event", () =>
  Effect.gen(function* () {
    const startMs = Date.parse("2026-07-01T09:00:00.000Z");
    yield* TestClock.setTime(startMs);
    const startAt = DateTime.makeUnsafe(startMs);
    const queries = yield* Queue.unbounded<number>();
    const settings = {
      autoResumeLimitedThreads: true,
      snoozeLimitedThreads: false,
    };

    const databaseLayer = SqlitePersistence.layerMemory;
    const baseRuntime = ProviderReplayHarness.layerWithRegistry(
      { name: "usage-limit-recovery-worker" },
      ProviderAdapterRegistry.layerFromAdapters([]),
      { databaseLayer, runEffectWorker: false, settings },
    );
    const observedProjectionStore = Layer.effect(
      ProjectionStore.ProjectionStoreV2,
      Effect.gen(function* () {
        const store = yield* ProjectionStore.ProjectionStoreV2;
        return ProjectionStore.ProjectionStoreV2.of({
          ...store,
          getLimitRecoveryCandidates: (now) =>
            Clock.currentTimeMillis.pipe(
              Effect.flatMap((nowMs) => Queue.offer(queries, nowMs - startMs)),
              Effect.andThen(store.getLimitRecoveryCandidates(now)),
            ),
        });
      }),
    ).pipe(Layer.provide(baseRuntime));

    const workerDeps = Layer.mergeAll(
      baseRuntime,
      observedProjectionStore,
      Scheduler.layer,
      ProviderRegistry.layerEmpty,
      ServerSettings.layerTest(settings),
    );

    const threadId = ThreadId.make("thread:limit-recovery-idle-sweep");
    const armedRunId = RunId.make("run:limit-recovery-armed");
    const failedRunId = RunId.make("run:limit-recovery-failed");

    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      // Seed one armed thread whose resetAt is 60s ahead so SQLite reports a 60s wake time.
      const thread = makeThread(threadId, startAt, {
        limitRecovery: {
          runId: armedRunId,
          resetAt: DateTime.formatIso(DateTime.makeUnsafe(startMs + 60_000)),
          autoResume: true,
        },
      });
      yield* sink.write({
        events: [
          threadCreatedEvent("event:limit-sweep:thread", thread, startAt),
          runEvent(
            "event:limit-sweep:armed-run",
            "run.created",
            makeRun(threadId, armedRunId, startAt, {
              status: "completed",
              completedAt: startAt,
            }),
            startAt,
          ),
        ],
      });

      yield* Layer.build(UsageLimitRecoveryWorker.layer);

      assert.equal(yield* Queue.take(queries), 0);
      // Eleven idle ticks before the recorded wake time, then the wake tick itself.
      yield* TestClock.adjust("60 seconds");
      assert.equal(yield* Queue.take(queries), 60_000);

      const streamingEvent: OrchestrationV2DomainEvent = turnItemUpdatedEvent(
        "event:limit-sweep:assistant-delta",
        {
          id: TurnItemId.make("item:limit-sweep:assistant"),
          threadId,
          runId: armedRunId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "running",
          title: null,
          startedAt: DateTime.makeUnsafe(startMs + 60_000),
          completedAt: null,
          updatedAt: DateTime.makeUnsafe(startMs + 60_000),
          type: "assistant_message",
          messageId: MessageId.make("message:limit-sweep:assistant"),
          text: "working",
          streaming: true,
        },
        DateTime.makeUnsafe(startMs + 60_000),
      );
      yield* sink.write({ events: [streamingEvent] });
      yield* TestClock.adjust("30 seconds");

      const failedAt = DateTime.makeUnsafe(startMs + 90_000);
      yield* sink.write({
        events: [
          runEvent(
            "event:limit-sweep:failed-run",
            "run.updated",
            makeRun(threadId, failedRunId, failedAt, {
              ordinal: 2,
              status: "failed",
              completedAt: failedAt,
            }),
            failedAt,
          ),
        ],
      });
      yield* TestClock.adjust("5 seconds");
      // A streaming item does not wake the worker; the failed run does on the 95s tick.
      assert.equal(yield* Queue.take(queries), 95_000);
    }).pipe(Effect.provide(workerDeps));
  }),
);

const decodePublicCommand = Schema.decodeSync(OrchestrationV2Command);
const HOUR_MS = 60 * 60 * 1000;
const nowMs = Date.parse("2026-10-19T12:00:00.000Z");

const failedThread = (failedAgoMs: number, resetAgoMs: number) => {
  const failedAt = DateTime.makeUnsafe(nowMs - failedAgoMs);
  const candidate: ProjectionStore.ProjectionLimitRecoveryCandidate = {
    id: ThreadId.make("thread:limited"),
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    projectId: ProjectId.make("project:limited"),
    runtimeMode: "approval-required",
    status: "failed",
    lastErrorClass: "usage_limit",
    usageLimitResetAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs - resetAgoMs)),
    latestRunId: RunId.make("run:limited"),
    latestRunCompletedAt: failedAt,
    updatedAt: failedAt,
    archivedAt: null,
    settledOverride: null,
    pendingRuntimeRequest: null,
    limitRecovery: null,
    snoozedUntil: null,
  };
  return candidate;
};

describe("limitFallbackCommand", () => {
  const codex = ProviderInstanceId.make("codex");
  const claude = ProviderInstanceId.make("claudeAgent");
  const makeProvider = (
    instanceId: ProviderInstanceId,
    driver: "claudeAgent" | "codex",
  ): ServerProvider => ({
    instanceId,
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
    models: [],
    slashCommands: [],
    skills: [],
  });
  const fallbackModelSelection = { instanceId: codex, model: "codex-test" };
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    autoFallbackLimitedClaudeThreads: true,
    fallbackModelSelection,
  };
  const claudeProvider = makeProvider(claude, "claudeAgent");
  const codexProvider = makeProvider(codex, "codex");
  const thread = { ...failedThread(1_000, 0), usageLimitResetAt: null };

  it("continues the same failed run on configured Codex without a reset time or prompt replay", () => {
    const input = [thread, settings, [claudeProvider, codexProvider], nowMs] as const;
    const command = limitFallbackCommand(...input);
    assert.isNotNull(command);
    assert.deepInclude(command!, {
      type: "message.dispatch",
      threadId: thread.id,
      manualContinuationOfRunId: thread.latestRunId!,
      usageLimitFallback: true,
      modelSelection: fallbackModelSelection,
      text: "",
      attachments: [],
    });
    assert.deepEqual(limitFallbackCommand(...input), command);
    assert.notProperty(decodePublicCommand(command!), "usageLimitFallback");
  });

  it("does not continue without opt-in, after snooze, or after Codex itself fails", () => {
    const providers = [claudeProvider, codexProvider];
    assert.isNull(
      limitFallbackCommand(
        thread,
        { ...settings, autoFallbackLimitedClaudeThreads: false },
        providers,
        nowMs,
      ),
    );
    assert.isNull(
      limitFallbackCommand(
        { ...thread, snoozedUntil: DateTime.makeUnsafe(nowMs + 60_000) },
        settings,
        providers,
        nowMs,
      ),
    );
    assert.isNull(
      limitFallbackCommand({ ...thread, providerInstanceId: codex }, settings, providers, nowMs),
    );
  });

  it("leaves the thread alone when Codex is exhausted or its runtime mode would change", () => {
    const exhaustedCodex: ServerProvider = {
      ...codexProvider,
      usageLimits: {
        checkedAt: codexProvider.checkedAt,
        windows: [{ id: "primary", kind: "session", label: "Session", usedPercent: 100 }],
      },
    };
    assert.isNull(limitFallbackCommand(thread, settings, [claudeProvider, exhaustedCodex], nowMs));
    assert.isNull(
      limitFallbackCommand(
        thread,
        settings,
        [claudeProvider, { ...codexProvider, supportedRuntimeModes: ["full-access"] }],
        nowMs,
      ),
    );
  });
});

it.effect.each([
  { state: "failed", stopped: false },
  { state: "stopped after failure", stopped: true },
])("a partial Claude turn continues once only when $state", ({ stopped }) =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const cwd = yield* checkpointWorkspace("claude-to-codex-quota");
    const threadId = ThreadId.make("thread:claude-to-codex-quota");
    const claude = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-test" };
    const codex = { instanceId: ProviderInstanceId.make("codex"), model: "codex-test" };
    const claudeDriver = ProviderDriverKind.make("claudeAgent");
    const codexDriver = ProviderDriverKind.make("codex");
    const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
    const claudeAdapter = McpToolkitSupport.makeScriptedProviderAdapter({
      ...claude,
      driver: claudeDriver,
      cwd,
      capabilities: ClaudeProviderCapabilities,
      turns,
    });
    const codexAdapter = McpToolkitSupport.makeScriptedProviderAdapter({
      ...codex,
      driver: codexDriver,
      cwd,
      capabilities: CodexProviderCapabilities,
      turns,
    });
    const providers: ReadonlyArray<ServerProvider> = [
      { ...claude, driver: claudeDriver },
      { ...codex, driver: codexDriver },
    ].map(({ instanceId, driver }) => ({
      instanceId,
      driver,
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: DateTime.formatIso(now),
      models: [],
      slashCommands: [],
      skills: [],
    }));
    const providerRegistry = Layer.effect(
      ProviderRegistry.ProviderRegistry,
      Effect.map(ProviderRegistry.ProviderRegistry, (service) =>
        ProviderRegistry.ProviderRegistry.of({
          ...service,
          getProviders: Effect.succeed(providers),
        }),
      ),
    ).pipe(Layer.provide(ProviderRegistry.layerEmpty));
    const base = McpToolkitSupport.makeMcpTestBaseLayer({
      prefix: "t3-claude-to-codex-quota-",
      name: "claude-to-codex-quota",
      adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([
        claudeAdapter,
        {
          ...codexAdapter,
          openSession: (input) =>
            codexAdapter.openSession(input).pipe(
              Effect.map((session) => ({
                ...session,
                ensureThread: (ensure) =>
                  session.ensureThread(ensure).pipe(
                    Effect.map((thread) => ({
                      ...thread,
                      id: ProviderThreadId.make(`codex:${thread.id}`),
                    })),
                  ),
              })),
            ),
        },
      ]),
      providerRegistry,
      settings: { autoFallbackLimitedClaudeThreads: true, fallbackModelSelection: codex },
    });
    const sweeps = new Map<string, Effect.Effect<void>>();
    const scheduler = Layer.succeed(Scheduler.Scheduler, {
      register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
        Effect.gen(function* () {
          const context = yield* Effect.context<R>();
          sweeps.set(name, work.pipe(Effect.provideContext(context), Effect.orDie));
        }),
    });

    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const editedFile = path.join(cwd, "migration.sql");
      const partial = "Migration edited; the focused test is still pending.";
      const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
        orchestrator.streamDomainEvents.pipe(
          Stream.filter(predicate),
          Stream.take(1),
          Stream.runDrain,
          Effect.forkScoped,
        );
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-quota-fallback"),
        threadId,
        projectId: ProjectId.make("project:claude-to-codex"),
        title: "Finish the migration",
        modelSelection: claude,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: cwd,
        createdBy: "user",
        creationSource: "web",
      });
      const claudeStarted = yield* watch(
        (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
      );
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("dispatch-quota-fallback"),
        messageId: MessageId.make("message:claude"),
        threadId,
        text: "Update the migration and run its focused test.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
        createdBy: "user",
        creationSource: "web",
      });
      yield* worker.drain();
      yield* Fiber.join(claudeStarted);
      const failed = yield* watch(
        (event) => event.type === "run.updated" && event.payload.status === "failed",
      );
      const source = turns[0]!;
      const sourceTurn = (yield* orchestrator.getThreadProjection(threadId)).providerTurns[0]!;
      yield* fs.writeFileString(editedFile, "-- partial change\n");
      yield* Queue.offer(source.events, {
        type: "turn_item.updated",
        driver: claudeDriver,
        turnItem: {
          id: TurnItemId.make("turn-item:claude-partial"),
          threadId,
          runId: source.turn.runId,
          nodeId: source.turn.rootNodeId,
          providerThreadId: sourceTurn.providerThreadId,
          providerTurnId: sourceTurn.id,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "completed",
          title: null,
          startedAt: now,
          completedAt: now,
          updatedAt: now,
          type: "assistant_message",
          messageId: MessageId.make("message:claude-partial"),
          text: partial,
          phase: "partial_answer",
          streaming: false,
        },
      });
      yield* Queue.offer(source.events, {
        type: "provider_turn.updated",
        driver: claudeDriver,
        providerTurn: { ...sourceTurn, status: "failed", completedAt: now },
      });
      yield* Queue.offer(source.events, {
        type: "turn.terminal",
        driver: claudeDriver,
        providerThreadId: sourceTurn.providerThreadId,
        providerTurnId: sourceTurn.id,
        runOrdinal: source.turn.runOrdinal,
        failureItemOrdinal: 2,
        status: "failed",
        failure: {
          class: "usage_limit",
          message: "Claude usage limit reached.",
          code: null,
          retryable: null,
          resetAt: null,
        },
        threadDisposition: "reusable",
      });
      yield* Fiber.join(failed);
      yield* worker.drain();
      if (stopped) {
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("stop-quota-fallback"),
          threadId,
        });
      }
      const sweep = sweeps.get("usage-limit-recovery")!;
      yield* sweep;
      yield* worker.drain();
      yield* sweep;
      yield* worker.drain();

      assert.equal(yield* fs.readFileString(editedFile), "-- partial change\n");
      if (stopped) {
        assert.lengthOf(turns, 1);
        return;
      }
      const projection = yield* orchestrator.getThreadProjection(threadId);
      const [first, second] = turns;
      assert.lengthOf(turns, 2);
      assert.equal(first!.turn.modelSelection.instanceId, claude.instanceId);
      assert.equal(second!.turn.modelSelection.instanceId, codex.instanceId);
      assert.equal(second!.turn.threadId, first!.turn.threadId);
      assert.equal(second!.turn.appThread.worktreePath, cwd);
      assert.equal(
        projection.runs.find((run) => run.id === second!.turn.runId)?.manualContinuationOfRunId,
        first!.turn.runId,
      );
      assert.notEqual(second!.turn.message.messageId, first!.turn.message.messageId);
      assert.include(second!.turn.message.text, "Continue where you left off.");
      assert.include(second!.turn.message.text, partial);
    }).pipe(
      Effect.provide(
        UsageLimitRecoveryWorker.layer.pipe(Layer.provide(scheduler), Layer.provideMerge(base)),
      ),
    );
  }),
);

describe("limitRecoveryCommand arming", () => {
  it("does not freshly arm a failure whose reset passed days ago", () => {
    const thread = failedThread(5 * 24 * HOUR_MS, 4 * 24 * HOUR_MS);
    assert.isNull(limitRecoveryCommand(thread, true, nowMs));
    assert.isNull(limitRecoveryCommand(thread, true, nowMs, true));
  });

  it("still arms a failure whose reset only just passed", () => {
    const thread = failedThread(6 * HOUR_MS, HOUR_MS);
    const arm = limitRecoveryCommand(thread, true, nowMs);
    assert.equal(arm?.type, "thread.metadata.update");
  });

  it.effect.each([
    { cancel: "after its limit", cancelStatus: "failed", resumed: false },
    { cancel: "as its limit lands", cancelStatus: "cancel_requested", resumed: false },
    { cancel: "never", cancelStatus: null, resumed: true },
  ] as const)(
    "a delegated child whose task is cancelled $cancel resumes at the reset: $resumed",
    ({ cancel, cancelStatus, resumed }) =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("claudeAgent");
        const instanceId = ProviderInstanceId.make("claudeAgent");
        const modelSelection = { instanceId, model: "claude-test" };
        const cwd = yield* checkpointWorkspace("task-cancel-usage-limit");
        let limitInFlight: Effect.Effect<void> = Effect.void;
        const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId,
          driver,
          model: modelSelection.model,
          cwd,
          capabilities: ClaudeProviderCapabilities,
          turns,
          onInterrupt: () => Effect.suspend(() => limitInFlight),
        });
        const sweeps = new Map<string, Effect.Effect<void>>();
        const base = McpToolkitSupport.makeMcpTestBaseLayer({
          prefix: "t3-task-cancel-usage-limit-",
          name: "task-cancel-usage-limit",
          adapterRegistry: ProviderAdapterRegistry.layerSingle(adapter),
          settings: { autoResumeLimitedThreads: true },
          environmentDescriptor: descriptorOf(
            EnvironmentId.make("environment:task-cancel-limit"),
            "Task Cancel Limit",
          ),
        });
        const layerTest = Layer.merge(
          OrchestratorMcpService.layer,
          UsageLimitRecoveryWorker.layer.pipe(
            Layer.provide(
              Layer.succeed(Scheduler.Scheduler, {
                register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
                  Effect.gen(function* () {
                    const context = yield* Effect.context<R>();
                    sweeps.set(name, work.pipe(Effect.provideContext(context), Effect.orDie));
                  }),
              }),
            ),
          ),
        ).pipe(Layer.provideMerge(base), Layer.provide(ProviderRegistry.layerEmpty));

        yield* Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const parentThreadId = ThreadId.make("thread:task-cancel-limit-parent");
          // Read the cursor before forking: `streamDomainEvents` reads it only once the fiber
          // runs, so an event committed in between would be missed and the join would hang.
          const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
            eventSink
              .latestSequence()
              .pipe(
                Effect.flatMap((afterSequence) =>
                  orchestrator
                    .streamDomainEventsFrom(afterSequence)
                    .pipe(
                      Stream.filter(predicate),
                      Stream.take(1),
                      Stream.runDrain,
                      Effect.forkScoped,
                    ),
                ),
              );
          const turnRunning = () =>
            watch(
              (event) =>
                event.type === "provider-turn.updated" && event.payload.status === "running",
            );
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-parent"),
            threadId: parentThreadId,
            projectId: ProjectId.make("project:task-cancel-limit"),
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
          const delegation = {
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
          } as const;
          yield* orchestrator.dispatch(delegation);
          yield* worker.drain();
          yield* Fiber.join(childRunning);
          const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
          const childThreadId = task.childThreadId!;
          const child = turns.find((entry) => entry.turn.threadId === childThreadId)!;
          const childTurn = (yield* orchestrator.getThreadProjection(childThreadId))
            .providerTurns[0]!;
          const sweep = Effect.andThen(
            Effect.suspend(() => sweeps.get("usage-limit-recovery")!),
            worker.drain(),
          );
          const scope: McpInvocationScope = {
            environmentId: EnvironmentId.make("environment:task-cancel-limit"),
            requestNamespace: "provider-session:task-cancel-limit",
            thread: {
              threadId: parentThreadId,
              providerSessionId: "provider-session:task-cancel-limit",
              providerInstanceId: instanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 1,
          };
          const cancelTask = Effect.gen(function* () {
            const result = yield* service.cancelTask(scope, {
              taskId: task.id,
              clientRequestId: "cancel-task",
            });
            yield* worker.drain();
            return result.status;
          });
          const now = yield* DateTime.now;
          const childFailed = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === child.turn.runId &&
              event.payload.status === "failed",
          );
          const hitLimit = Effect.forEach(
            [
              {
                type: "provider_turn.updated",
                driver,
                providerTurn: { ...childTurn, status: "failed", completedAt: now },
              },
              {
                type: "turn.terminal",
                driver,
                providerThreadId: childTurn.providerThreadId,
                providerTurnId: childTurn.id,
                runOrdinal: child.turn.runOrdinal,
                failureItemOrdinal: 1,
                status: "failed",
                failure: {
                  class: "usage_limit",
                  message: "Claude usage limit reached.",
                  code: null,
                  retryable: null,
                  resetAt: DateTime.formatIso(DateTime.add(now, { minutes: 1 })),
                },
                threadDisposition: "reusable",
              },
            ] satisfies ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>,
            (event) => Queue.offer(child.events, event),
            { discard: true },
          );
          let cancelled: string | null = null;
          if (cancel === "as its limit lands") {
            limitInFlight = hitLimit;
            cancelled = yield* cancelTask;
          } else {
            yield* hitLimit;
          }
          yield* Fiber.join(childFailed);
          yield* worker.drain();
          yield* sweep;
          if (cancel === "after its limit") cancelled = yield* cancelTask;
          if (cancel === "never") {
            const sibling = { ...delegation, commandId: CommandId.make("waiting-sibling") };
            yield* orchestrator.dispatch(sibling);
            const siblings = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents;
            const parked = yield* Deferred.make<void>();
            const start = yield* worker
              .runOnce({
                launchSlot: { capacity: 1, release: Deferred.succeed(parked, undefined) },
              })
              .pipe(Effect.forkScoped);
            yield* Deferred.await(parked);
            yield* TestClock.adjust("59 seconds");
            yield* orchestrator.dispatch(sibling);
            assert.deepEqual(
              (yield* orchestrator.getThreadProjection(parentThreadId)).subagents.map(
                (item) => item.id,
              ),
              siblings.map((item) => item.id),
            );
            assert.lengthOf(turns, 2);
            yield* service.cancelTask(scope, {
              taskId: siblings.find((item) => item.id !== task.id)!.id,
              clientRequestId: "cancel-waiting",
            });
            yield* Fiber.join(start);
            yield* TestClock.adjust("1 second");
            assert.lengthOf(turns, 2);
          }
          assert.equal(cancelled, cancelStatus);
          if (cancel !== "never") yield* TestClock.adjust("1 minute");
          yield* sweep;
          const childAfter = yield* orchestrator.getThreadProjection(childThreadId);
          assert.deepEqual(
            childAfter.messages.flatMap((message) =>
              message.role === "user" ? [message.text] : [],
            ),
            resumed ? ["Review the change", "Continue where you left off."] : ["Review the change"],
          );
        }).pipe(Effect.provide(layerTest));
      }),
  );
});
