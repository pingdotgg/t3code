import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  DEFAULT_ACCOUNT_ROTATION_CONFIG,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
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
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import type { McpInvocationScope } from "../mcp/McpInvocationContext.ts";
import { descriptorOf } from "../peer/PeerLinks.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ProviderQuotaPoolService from "../quotaPool/ProviderQuotaPoolService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import { ClaudeProviderCapabilities } from "./Adapters/ClaudeAdapter.ts";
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
import { limitRecoveryCommand } from "./usageLimitRecovery.ts";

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

const HOUR_MS = 60 * 60 * 1000;
const nowMs = Date.parse("2026-10-19T12:00:00.000Z");

const failedThread = (failedAgoMs: number, resetAgoMs: number) => {
  const failedAt = DateTime.makeUnsafe(nowMs - failedAgoMs);
  const candidate: ProjectionStore.ProjectionLimitRecoveryCandidate = {
    id: ThreadId.make("thread:limited"),
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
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
        ).pipe(Layer.provideMerge(base));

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

describe("automatic account failover", () => {
  const makeServerProvider = (
    instanceId: ProviderInstanceId,
    driver: ProviderDriverKind,
    displayName: string,
    model: string,
    usedPercent: number,
  ): ServerProvider =>
    ({
      instanceId,
      driver,
      displayName,
      enabled: true,
      installed: true,
      availability: "available",
      status: "ready",
      checkedAt: "2026-10-19T12:00:00.000Z",
      auth: { status: "authenticated", email: `${instanceId}@example.com` },
      models: [{ slug: model, name: model, isCustom: false, capabilities: null }],
      usageLimits: {
        checkedAt: "2026-10-19T12:00:00.000Z",
        windows: [
          {
            id: "five_hour",
            kind: "session",
            label: "Session",
            usedPercent,
            resetsAt: "2026-10-19T16:00:00.000Z",
          },
        ],
      },
    }) as unknown as ServerProvider;

  it.effect(
    "switches a root thread after a mid-turn tool execution even with resetAt=null and autoResume=false",
    () =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("antigravity");
        const agyBerlin = ProviderInstanceId.make("antigravity_berlin");
        const agyPersonal = ProviderInstanceId.make("antigravity_mvnevesbrb");
        const model = "gemini-4-neon";
        const cwd = yield* checkpointWorkspace("failover-agy-mid-turn");
        const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const adapterA = McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId: agyBerlin,
          driver,
          model,
          cwd,
          capabilities: ClaudeProviderCapabilities,
          turns,
        });
        const adapterB = McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId: agyPersonal,
          driver,
          model,
          cwd,
          capabilities: ClaudeProviderCapabilities,
          turns,
        });
        const providers = [
          makeServerProvider(agyBerlin, driver, "agy-berlin", model, 100),
          makeServerProvider(agyPersonal, driver, "agy-mvnevesbrb", model, 15),
        ];
        const sweeps = new Map<string, Effect.Effect<void>>();
        const base = McpToolkitSupport.makeMcpTestBaseLayer({
          prefix: "t3-failover-agy-",
          name: "failover-agy",
          adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([adapterA, adapterB]),
          providerRegistry: ProviderRegistryMock.layer(providers),
          settings: {
            autoResumeLimitedThreads: false,
            snoozeLimitedThreads: false,
            providerInstances: {
              [agyBerlin]: { driver, enabled: true },
              [agyPersonal]: { driver, enabled: true },
            },
            accountRotation: {
              ...DEFAULT_ACCOUNT_ROTATION_CONFIG,
              enabled: true,
              instanceIds: [agyBerlin, agyPersonal],
              autoSwitchOnUsageLimit: true,
            },
          },
          environmentDescriptor: descriptorOf(
            EnvironmentId.make("environment:failover-agy"),
            "Failover Agy",
          ),
        });
        const layerQuota = ProviderQuotaPoolService.layer.pipe(Layer.provideMerge(base));
        const layerTest = UsageLimitRecoveryWorker.layer.pipe(
          Layer.provide(
            Layer.succeed(Scheduler.Scheduler, {
              register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
                Effect.gen(function* () {
                  const context = yield* Effect.context<R>();
                  sweeps.set(name, work.pipe(Effect.provideContext(context), Effect.orDie));
                }),
            }),
          ),
          Layer.provideMerge(layerQuota),
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const threadId = ThreadId.make("thread:failover-agy");
          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-agy"),
            threadId,
            projectId: ProjectId.make("project:failover-agy"),
            title: "Agy Failover",
            modelSelection: { instanceId: agyBerlin, model },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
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
          const turnRunning = yield* watch(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("start-agy"),
            threadId,
            messageId: MessageId.make("message:start-agy"),
            text: "Run tests and fix failures",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(turnRunning);

          const initial = turns[0]!;
          const projectionBefore = yield* orchestrator.getThreadProjection(threadId);
          const providerTurn = projectionBefore.providerTurns[0]!;
          const rootRun = projectionBefore.runs[0]!;
          const now = yield* DateTime.now;
          // Record a completed command execution so side-effect handoff wording is used.
          yield* eventSink.write({
            events: [
              turnItemUpdatedEvent(
                "event:failover-agy:cmd",
                {
                  id: TurnItemId.make("item:failover-agy:cmd"),
                  threadId,
                  runId: rootRun.id,
                  nodeId: rootRun.rootNodeId!,
                  providerThreadId: providerTurn.providerThreadId,
                  providerTurnId: providerTurn.id,
                  nativeItemRef: null,
                  parentItemId: null,
                  ordinal: 2,
                  status: "completed",
                  title: "Run tests",
                  startedAt: now,
                  completedAt: now,
                  updatedAt: now,
                  type: "command_execution",
                  input: "vp test",
                },
                now,
              ),
            ],
          });

          const runFailed = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === rootRun.id &&
              event.payload.status === "failed",
          );
          yield* Queue.offer(initial.events, {
            type: "provider_turn.updated",
            driver,
            providerTurn: { ...providerTurn, status: "failed", completedAt: now },
          });
          yield* Queue.offer(initial.events, {
            type: "turn.terminal",
            driver,
            providerThreadId: providerTurn.providerThreadId,
            providerTurnId: providerTurn.id,
            runOrdinal: initial.turn.runOrdinal,
            failureItemOrdinal: 3,
            status: "failed",
            failure: {
              class: "usage_limit",
              message: "Antigravity quota exhausted.",
              code: "QUOTA_EXHAUSTED",
              retryable: true,
              resetAt: null,
            },
            threadDisposition: "reusable",
          });
          yield* Fiber.join(runFailed);
          yield* worker.drain();

          yield* sweeps.get("usage-limit-recovery")!;
          yield* worker.drain();

          const after = yield* orchestrator.getThreadProjection(threadId);
          assert.equal(after.thread.providerInstanceId, agyPersonal);
          assert.lengthOf(after.runs, 2);
          assert.equal(after.runs[1]!.providerInstanceId, agyPersonal);
          assert.equal(after.runs[1]!.usageLimitContinuationOfRunId, rootRun.id);
          const continuationMessage = after.messages.find(
            (message) => message.id === after.runs[1]!.userMessageId,
          );
          assert.include(
            continuationMessage?.text ?? "",
            "inspect current workspace and git state before repeating any side-effecting action",
          );
        }).pipe(Effect.provide(layerTest));
      }),
  );

  it.effect(
    "walks codex_a -> codex_b -> pi deepseek in order and stops at maxAutoSwitchesPerChain",
    () =>
      Effect.gen(function* () {
        const codexDriver = ProviderDriverKind.make("codex");
        const piDriver = ProviderDriverKind.make("pi");
        const codexA = ProviderInstanceId.make("codex_a");
        const codexB = ProviderInstanceId.make("codex_b");
        const pi = ProviderInstanceId.make("pi");
        const codexModel = "gpt-6.2-sol";
        const piModel = "opencode-go/deepseek-v4.1-flash";
        const cwd = yield* checkpointWorkspace("failover-chain");
        const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const adapterA = McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId: codexA,
          driver: codexDriver,
          model: codexModel,
          cwd,
          capabilities: ClaudeProviderCapabilities,
          turns,
        });
        const adapterB = McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId: codexB,
          driver: codexDriver,
          model: codexModel,
          cwd,
          capabilities: ClaudeProviderCapabilities,
          turns,
        });
        const adapterPi = McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId: pi,
          driver: piDriver,
          model: piModel,
          cwd,
          capabilities: ClaudeProviderCapabilities,
          turns,
        });
        const providers = [
          makeServerProvider(codexA, codexDriver, "codex-a", codexModel, 50),
          makeServerProvider(codexB, codexDriver, "codex-b", codexModel, 20),
          makeServerProvider(pi, piDriver, "Pi", piModel, 5),
        ];
        const sweeps = new Map<string, Effect.Effect<void>>();
        const base = McpToolkitSupport.makeMcpTestBaseLayer({
          prefix: "t3-failover-chain-",
          name: "failover-chain",
          adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([
            adapterA,
            adapterB,
            adapterPi,
          ]),
          providerRegistry: ProviderRegistryMock.layer(providers),
          settings: {
            autoResumeLimitedThreads: false,
            providerInstances: {
              [codexA]: { driver: codexDriver, enabled: true },
              [codexB]: { driver: codexDriver, enabled: true },
              [pi]: { driver: piDriver, enabled: true },
            },
            accountRotation: {
              ...DEFAULT_ACCOUNT_ROTATION_CONFIG,
              enabled: true,
              instanceIds: [codexA, codexB],
              fallbackChain: [{ instanceId: pi, model: piModel }],
              autoSwitchOnUsageLimit: true,
              maxAutoSwitchesPerChain: 2,
            },
          },
          environmentDescriptor: descriptorOf(
            EnvironmentId.make("environment:failover-chain"),
            "Failover Chain",
          ),
        });
        const layerQuota = ProviderQuotaPoolService.layer.pipe(Layer.provideMerge(base));
        const layerTest = UsageLimitRecoveryWorker.layer.pipe(
          Layer.provide(
            Layer.succeed(Scheduler.Scheduler, {
              register: <E, R>(name: string, work: Effect.Effect<void, E, R>) =>
                Effect.gen(function* () {
                  const context = yield* Effect.context<R>();
                  sweeps.set(name, work.pipe(Effect.provideContext(context), Effect.orDie));
                }),
            }),
          ),
          Layer.provideMerge(layerQuota),
        );

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const threadId = ThreadId.make("thread:failover-chain");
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
          const failTurn = (turnIndex: number, driver: ProviderDriverKind) =>
            Effect.gen(function* () {
              const started = turns[turnIndex]!;
              const proj = yield* orchestrator.getThreadProjection(threadId);
              const run = proj.runs.find((entry) => entry.id === started.turn.runId)!;
              const pTurn = proj.providerTurns.find(
                (entry) => entry.runAttemptId === run.activeAttemptId && entry.status !== "failed",
              )!;
              const now = yield* DateTime.now;
              const failed = yield* watch(
                (event) =>
                  event.type === "run.updated" &&
                  event.payload.id === started.turn.runId &&
                  event.payload.status === "failed",
              );
              yield* Queue.offer(started.events, {
                type: "provider_turn.updated",
                driver,
                providerTurn: { ...pTurn, status: "failed", completedAt: now },
              });
              yield* Queue.offer(started.events, {
                type: "turn.terminal",
                driver,
                providerThreadId: pTurn.providerThreadId,
                providerTurnId: pTurn.id,
                runOrdinal: started.turn.runOrdinal,
                failureItemOrdinal: 2,
                status: "failed",
                failure: {
                  class: "usage_limit",
                  message: "Usage limit hit.",
                  code: null,
                  retryable: true,
                  resetAt: null,
                },
                threadDisposition: "reusable",
              });
              yield* Fiber.join(failed);
              yield* worker.drain();
            });

          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-chain"),
            threadId,
            projectId: ProjectId.make("project:failover-chain"),
            title: "Chain Failover",
            modelSelection: { instanceId: codexA, model: codexModel },
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: cwd,
            createdBy: "user",
            creationSource: "web",
          });
          const firstRunning = yield* watch(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          );
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("start-chain"),
            threadId,
            messageId: MessageId.make("message:start-chain"),
            text: "Continue chain",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(firstRunning);

          const secondRunning = yield* watch(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          );
          yield* failTurn(0, codexDriver);
          yield* sweeps.get("usage-limit-recovery")!;
          yield* worker.drain();
          yield* Fiber.join(secondRunning);

          const thirdRunning = yield* watch(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          );
          yield* failTurn(1, codexDriver);
          yield* sweeps.get("usage-limit-recovery")!;
          yield* worker.drain();
          yield* Fiber.join(thirdRunning);

          yield* failTurn(2, piDriver);
          yield* sweeps.get("usage-limit-recovery")!;
          yield* worker.drain();

          const finalProjection = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(
            finalProjection.runs.map((run) => [run.providerInstanceId, run.modelSelection.model]),
            [
              [codexA, codexModel],
              [codexB, codexModel],
              [pi, piModel],
            ],
          );
        }).pipe(Effect.provide(layerTest));
      }),
  );

  it.effect(
    "blocks premature auto-settle on a limited delegated subagent and never switches a stopped run",
    () =>
      Effect.gen(function* () {
        const driver = ProviderDriverKind.make("antigravity");
        const agyBerlin = ProviderInstanceId.make("antigravity_berlin");
        const agyPersonal = ProviderInstanceId.make("antigravity_mvnevesbrb");
        const model = "gemini-4-neon";
        const cwd = yield* checkpointWorkspace("failover-subagent");
        const turns: Array<McpToolkitSupport.ScriptedStartedTurn> = [];
        const adapterA = McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId: agyBerlin,
          driver,
          model,
          cwd,
          capabilities: ClaudeProviderCapabilities,
          turns,
        });
        const adapterB = McpToolkitSupport.makeScriptedProviderAdapter({
          instanceId: agyPersonal,
          driver,
          model,
          cwd,
          capabilities: ClaudeProviderCapabilities,
          turns,
        });
        const providers = [
          makeServerProvider(agyBerlin, driver, "agy-berlin", model, 100),
          makeServerProvider(agyPersonal, driver, "agy-mvnevesbrb", model, 10),
        ];
        const sweeps = new Map<string, Effect.Effect<void>>();
        const base = McpToolkitSupport.makeMcpTestBaseLayer({
          prefix: "t3-failover-subagent-",
          name: "failover-subagent",
          adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([adapterA, adapterB]),
          providerRegistry: ProviderRegistryMock.layer(providers),
          settings: {
            autoResumeLimitedThreads: false,
            providerInstances: {
              [agyBerlin]: { driver, enabled: true },
              [agyPersonal]: { driver, enabled: true },
            },
            accountRotation: {
              ...DEFAULT_ACCOUNT_ROTATION_CONFIG,
              enabled: true,
              instanceIds: [agyBerlin, agyPersonal],
              autoSwitchOnUsageLimit: true,
            },
          },
          environmentDescriptor: descriptorOf(
            EnvironmentId.make("environment:failover-subagent"),
            "Failover Subagent",
          ),
        });
        const layerQuota = ProviderQuotaPoolService.layer.pipe(Layer.provideMerge(base));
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
        ).pipe(Layer.provideMerge(layerQuota));

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const eventSink = yield* EventSink.EventSinkV2;
          const parentThreadId = ThreadId.make("thread:failover-parent");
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

          yield* orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make("create-parent-fo"),
            threadId: parentThreadId,
            projectId: ProjectId.make("project:failover-subagent"),
            title: "Parent",
            modelSelection: { instanceId: agyBerlin, model },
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
            commandId: CommandId.make("start-parent-fo"),
            threadId: parentThreadId,
            messageId: MessageId.make("message:start-parent-fo"),
            text: "Delegate work",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          });
          yield* worker.drain();
          yield* Fiber.join(parentRunning);
          const parentRun = (yield* orchestrator.getThreadProjection(parentThreadId)).runs[0]!;
          const childRunning = yield* watch(
            (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
          );
          yield* orchestrator.dispatch({
            type: "delegated_task.request",
            commandId: CommandId.make("delegate-fo"),
            parentThreadId,
            parentRunId: parentRun.id,
            parentNodeId: parentRun.rootNodeId!,
            task: "Finish subagent work",
            modelSelection: { instanceId: agyBerlin, model },
            runtimeMode: "full-access",
            interactionMode: "default",
            completionWake: "always",
            createdBy: "agent",
            creationSource: "mcp",
          });
          yield* worker.drain();
          yield* Fiber.join(childRunning);

          const task = (yield* orchestrator.getThreadProjection(parentThreadId)).subagents[0]!;
          const childThreadId = task.childThreadId!;
          const childTurnStarted = turns.find((entry) => entry.turn.threadId === childThreadId)!;
          const childProviderTurn = (yield* orchestrator.getThreadProjection(childThreadId))
            .providerTurns[0]!;
          const now = yield* DateTime.now;
          const childFailed = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id === childTurnStarted.turn.runId &&
              event.payload.status === "failed",
          );
          yield* Queue.offer(childTurnStarted.events, {
            type: "provider_turn.updated",
            driver,
            providerTurn: { ...childProviderTurn, status: "failed", completedAt: now },
          });
          yield* Queue.offer(childTurnStarted.events, {
            type: "turn.terminal",
            driver,
            providerThreadId: childProviderTurn.providerThreadId,
            providerTurnId: childProviderTurn.id,
            runOrdinal: childTurnStarted.turn.runOrdinal,
            failureItemOrdinal: 1,
            status: "failed",
            failure: {
              class: "usage_limit",
              message: "Quota exhausted.",
              code: null,
              retryable: true,
              resetAt: null,
            },
            threadDisposition: "reusable",
          });
          yield* Fiber.join(childFailed);
          yield* worker.drain();

          const settleAttempt = yield* Effect.exit(
            orchestrator.dispatch({
              type: "thread.auto-settle",
              commandId: CommandId.make("auto-settle-child-fo"),
              threadId: childThreadId,
              snapshotAt: yield* DateTime.now,
            }),
          );
          assert.isTrue(settleAttempt._tag === "Failure");

          // Stopping the child prevents automatic failover.
          yield* orchestrator.dispatch({
            type: "thread.stop",
            commandId: CommandId.make("stop-child-fo"),
            threadId: childThreadId,
          });
          yield* sweeps.get("usage-limit-recovery")!;
          yield* worker.drain();

          const childAfter = yield* orchestrator.getThreadProjection(childThreadId);
          assert.equal(childAfter.thread.providerInstanceId, agyBerlin);
          assert.lengthOf(childAfter.runs, 1);
        }).pipe(Effect.provide(layerTest));
      }),
  );
});
